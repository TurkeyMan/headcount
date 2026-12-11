// Domain core: org chart and seats, side-context, conversations, knowledge base, tickets/items,
// projects, events and notices, vault. Plain synchronous DB work; tools and CLI are thin wrappers.
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DB, DATA_DIR, ftsQuery, now } from './db.ts';

export type Position = {
  id: number; slug: string; title: string; description: string; role_prompt: string;
  reports_to: number | null; kind: 'standing' | 'worker'; model: string | null; can_manage: number; account_id: number | null;
};
export type Account = { id: number; name: string; provider: 'claude' | 'codex'; kind: 'default' | 'config_dir' | 'api_key_env'; value: string; note: string; usage_json: string | null; usage_at: string | null };
export type Request = { id: number; asker_id: number; to_id: number; session_id: number | null; ticket_id: number | null; working_on: string; refs: string; why_yours: string; conversation_id: number | null; situation: string; question: string; options: string; status: 'open' | 'answered' | 'withdrawn'; answer: string | null; answered_by: number | null; created_at: string; answered_at: string | null };
/** Whether a model name belongs to a provider. Claude models are named claude-*; anything else is taken to be Codex's. */
export const modelFits = (provider: string, model: string | null | undefined) => !model || (provider === 'claude') === /^(claude|opus|sonnet|haiku|fable)/i.test(model);
export type Staff = {
  id: number; handle: string; name: string; kind: 'agent' | 'human';
  manager_id: number | null; status: 'active' | 'retired'; persona: string | null; model: string | null; account_id: number | null;
};
export type Session = {
  id: number; staff_id: number; position_id: number | null; sdk_session_id: string | null; status: string;
  prompt: string | null; home_dir: string | null; ticket_id: number | null; turns: number; cost_usd: number;
  end_requested: number; keep_home: number; summary: string | null; error: string | null; model: string | null; account_id: number | null; runtime: 'claude' | 'codex' | null; updated_at: string;
};
export type Ticket = {
  id: number; kind: string; project_id: number | null; milestone_id: number | null; parent_id: number | null;
  title: string; brief: string; now: string; status: string; priority: string; created_by: number;
  owner_id: number | null; assignee_id: number | null; origin_ticket_id: number | null; origin_session_id: number | null;
  due_at: string | null; workdirs: string; result: string | null; created_at: string; updated_at: string;
};
export type Item = {
  id: number; owner_type: string; owner_id: number; kind: string; text: string; state: string;
  outcome: string | null; sub_ticket_id: number | null;
};
type Conversation = { id: number; title: string; agenda: string; kind: string; status: string; created_by: number; summary: string | null; created_at: string; updated_at: string };
type Project = { id: number; slug: string; name: string; description: string; lead_id: number | null; status: string; now: string; health: string };
export type EntityRef = [type: string, id: number];

export class HarnessError extends Error {}
const fail = (msg: string): never => { throw new HarnessError(msg); };

export const TICKET_KINDS = ['task', 'epic', 'issue'] as const;
export const TICKET_STATUSES = ['backlog', 'open', 'in_progress', 'blocked', 'review', 'done', 'cancelled'] as const;
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const ITEM_KINDS = ['scope', 'risk', 'consideration', 'check'] as const;
const ITEM_HEADINGS: Record<string, string> = { scope: 'Scope', risk: 'Risks', consideration: 'Considerations', check: 'Checklist' };
const LINE = 160, LOG_LINE = 240, KB_MAX = 8000, CTX_MAX = 2000;

const normTag = (t: string) => t.trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-');
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'untitled';
const excerpt = (s: string, n = 280) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : '');
/** Enforce terseness: one line, bounded length. */
function terse(s: string, max: number, what: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (!t) fail(`${what} cannot be empty`);
  if (t.length > max) fail(`${what} must be one terse line (max ${max} chars, got ${t.length}). Put detail in a conversation or KB article and link it.`);
  return t;
}
const closed = (status: string) => status === 'done' || status === 'cancelled';

export class Harness {
  db: DB;
  constructor(db: DB = new DB()) { this.db = db; this.ensureDefaultAccounts(); }

  // ───────────────────────────── references ─────────────────────────────

  /** "T-12", "C-5", "V-3", "S-2", "kb:slug", "P:slug" → [entity_type, id] */
  resolveRef(ref: string): EntityRef {
    const m = /^([TCVS])-?(\d+)$/i.exec(ref.trim());
    if (m) {
      const type = ({ T: 'ticket', C: 'conversation', V: 'vault', S: 'session' } as Record<string, string>)[m[1].toUpperCase()];
      const id = Number(m[2]);
      if (type === 'ticket') this.ticket(id); else if (type === 'conversation') this.conversation(id);
      return [type, id];
    }
    if (/^kb:/i.test(ref)) return ['kb_article', this.kbArticle(ref.slice(3)).id];
    if (/^(p|project):/i.test(ref)) return ['project', this.project(ref.replace(/^\w+:/, '')).id];
    return fail(`Bad reference "${ref}". Use T-12 (ticket), C-5 (conversation), kb:slug (article), P:slug (project), V-3 (vault).`);
  }

  refString([type, id]: EntityRef): string {
    switch (type) {
      case 'ticket': return `T-${id}`;
      case 'conversation': return `C-${id}`;
      case 'vault': return `V-${id}`;
      case 'session': return `S-${id}`;
      case 'request': return `D-${id}`;
      case 'kb_article': return 'kb:' + (this.db.get<{ slug: string }>('SELECT slug FROM kb_articles WHERE id=?', id)?.slug ?? id);
      case 'project': return 'P:' + (this.db.get<{ slug: string }>('SELECT slug FROM projects WHERE id=?', id)?.slug ?? id);
      default: return `${type}:${id}`;
    }
  }

  private refTitle([type, id]: EntityRef): string {
    const table = ({ ticket: 'tickets', conversation: 'conversations', kb_article: 'kb_articles', vault: 'vault' } as Record<string, string>)[type];
    const title = table ? this.db.get<{ title: string }>(`SELECT title FROM ${table} WHERE id=?`, id)?.title : undefined;
    return `${this.refString([type, id])}${title ? ` "${title}"` : ''}`;
  }

  addLink(from: string, to: string, by: number, note?: string) {
    const f = this.resolveRef(from), t = this.resolveRef(to);
    this.db.run('INSERT OR IGNORE INTO links (from_type,from_id,to_type,to_id,note,created_by,created_at) VALUES (?,?,?,?,?,?,?)', f[0], f[1], t[0], t[1], note ?? null, by, now());
    return `Linked ${this.refString(f)} ↔ ${this.refString(t)}`;
  }

  /** Everything linked to an entity, in either direction. */
  linksOf(type: string, id: number): string[] {
    return this.db.all<any>(
      `SELECT to_type AS t, to_id AS i, note FROM links WHERE from_type=? AND from_id=?
       UNION SELECT from_type, from_id, note FROM links WHERE to_type=? AND to_id=?`, type, id, type, id)
      .map(l => this.refTitle([l.t, l.i]) + (l.note ? ` — ${l.note}` : ''));
  }

  // ───────────────────────────── org ─────────────────────────────

  position(ref: string | number): Position {
    const p = typeof ref === 'number'
      ? this.db.get<Position>('SELECT * FROM positions WHERE id=?', ref)
      : this.db.get<Position>('SELECT * FROM positions WHERE slug=?', ref);
    return p ?? fail(`No such position: ${ref}`);
  }

  positions(): Position[] { return this.db.all<Position>('SELECT * FROM positions ORDER BY id'); }

  /** Create or update a position. */
  definePosition(p: {
    slug: string; title?: string; description?: string; role_prompt?: string; reports_to?: string;
    kind?: 'standing' | 'worker'; model?: string; can_manage?: boolean; account?: string; expertise?: string[];
  }): Position {
    const existing = this.db.get<Position>('SELECT * FROM positions WHERE slug=?', p.slug);
    const accountId = p.account === undefined ? existing?.account_id ?? null : p.account ? this.account(p.account).id : null;
    const parent = p.reports_to === undefined ? existing?.reports_to ?? null : p.reports_to ? this.position(p.reports_to).id : null;
    if (!existing) {
      if (!p.title) fail('A new position needs a title');
      this.db.run(`INSERT INTO positions (slug,title,description,role_prompt,reports_to,kind,model,can_manage,account_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        slugify(p.slug), p.title!, p.description ?? '', p.role_prompt ?? '', parent, p.kind ?? 'standing', p.model || null, p.can_manage ? 1 : 0, accountId, now());
      if (p.expertise) this.setTags('position', this.position(slugify(p.slug)).id, p.expertise);
      return this.position(slugify(p.slug));
    }
    this.db.run('UPDATE positions SET title=?, description=?, role_prompt=?, reports_to=?, kind=?, model=?, can_manage=?, account_id=? WHERE id=?',
      p.title ?? existing.title, p.description ?? existing.description, p.role_prompt ?? existing.role_prompt, parent, p.kind ?? existing.kind,
      p.model === undefined ? existing.model : p.model || null, p.can_manage === undefined ? existing.can_manage : p.can_manage ? 1 : 0, accountId, existing.id);
    if (p.expertise) this.setTags('position', existing.id, p.expertise);
    return this.position(existing.id);
  }

  // ── accounts and models ──

  account(ref: string | number): Account {
    const l = typeof ref === 'number' ? this.db.get<Account>('SELECT * FROM accounts WHERE id=?', ref) : this.db.get<Account>('SELECT * FROM accounts WHERE name=?', ref);
    return l ?? fail(`No such account: ${ref}. See account_list.`);
  }

  accounts(): Account[] { return this.db.all<Account>('SELECT * FROM accounts ORDER BY name'); }

  /**
   * Create or update an account. `value` is a profile directory (config_dir) or the name of an environment variable (api_key_env),
   * never a secret. A config_dir account with no directory gets one under the data directory, to be signed in to once by a person.
   */
  defineAccount(p: { name: string; kind?: Account['kind']; value?: string; note?: string; provider?: string }): Account {
    const name = slugify(p.name), existing = this.db.get<Account>('SELECT * FROM accounts WHERE name=?', name);
    const provider = p.provider ?? existing?.provider ?? 'claude';
    if (provider !== 'claude' && provider !== 'codex') fail('provider is "claude" or "codex"');
    const kind = p.kind ?? existing?.kind ?? 'default';
    let value = (p.value ?? (existing?.kind === kind ? existing.value : '')).trim();
    if (kind === 'default') value = '';
    if (kind === 'config_dir' && !value) value = join(DATA_DIR, 'accounts', name);
    if (kind === 'api_key_env') {
      if (provider === 'codex') fail('Codex accounts are a sign-in: use kind "default" or "config_dir". To use an API key, sign that profile in with it using the Codex CLI.');
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) fail('For api_key_env, give the NAME of an environment variable (e.g. ANTHROPIC_API_KEY_TEAM_B), not the key itself. Keys are never stored in the harness.');
    }
    if (kind === 'config_dir') mkdirSync(value, { recursive: true });
    if (existing) this.db.run('UPDATE accounts SET kind=?, value=?, note=?, provider=?, usage_json=CASE WHEN kind=? AND value=? AND provider=? THEN usage_json ELSE NULL END WHERE id=?',
      kind, value, p.note ?? existing.note, provider, kind, value, provider, existing.id);
    else this.db.run('INSERT INTO accounts (name,provider,kind,value,note,created_at) VALUES (?,?,?,?,?,?)', name, provider, kind, value, p.note ?? '', now());
    return this.account(name);
  }

  /** The account sessions use when nothing names one: HARNESS_ACCOUNT, else this machine's Claude sign-in. */
  defaultAccount(): Account | null {
    const named = process.env.HARNESS_ACCOUNT;
    return (named ? this.db.get<Account>('SELECT * FROM accounts WHERE name=?', named) : undefined)
      ?? this.db.get<Account>(`SELECT * FROM accounts WHERE provider='claude' AND kind='default' ORDER BY id LIMIT 1`) ?? null;
  }

  /** Every installation starts with the machine's own Claude and Codex sign-ins registered. */
  ensureDefaultAccounts() {
    for (const provider of ['claude', 'codex'])
      if (!this.db.get(`SELECT 1 FROM accounts WHERE provider=? AND kind='default'`, provider) && !this.db.get('SELECT 1 FROM accounts WHERE name=?', provider))
        this.db.run('INSERT INTO accounts (name,provider,kind,value,note,created_at) VALUES (?,?,?,?,?,?)', provider, provider, 'default', '', `This machine's own ${provider === 'claude' ? 'Claude' : 'Codex'} sign-in`, now());
  }

  setAccountUsage(id: number, usage: unknown) { this.db.run('UPDATE accounts SET usage_json=?, usage_at=? WHERE id=?', JSON.stringify(usage), now(), id); }

  /** An account as shown to people and agents: where it points, how to sign it in, and its last usage reading. */
  accountView(a: Account) {
    const cli = a.provider === 'codex' ? 'codex login' : 'claude', variable = a.provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR';
    return {
      name: a.name, provider: a.provider, kind: a.kind, value: a.value, note: a.note,
      sign_in: a.kind === 'config_dir' ? `$env:${variable}='${a.value}'; ${cli}` : a.kind === 'default' ? cli : `set ${a.value} where the host runs`,
      usage: a.usage_json ? JSON.parse(a.usage_json) as { ok: boolean; windows: { label: string; used_pct: number | null; resets_at: string | null }[]; models: { id: string; name?: string; default?: boolean }[]; [k: string]: unknown } : null,
    };
  }

  deleteAccount(name: string) {
    const l = this.account(name);
    this.db.run('UPDATE positions SET account_id=NULL WHERE account_id=?', l.id);
    this.db.run('UPDATE staff SET account_id=NULL WHERE account_id=?', l.id);
    this.db.run('DELETE FROM accounts WHERE id=?', l.id);
  }

  /** Per-person overrides of the position's model and account, plus name/persona. Empty string clears an override. */
  setStaff(handle: string, patch: { model?: string; account?: string; persona?: string; name?: string; expertise?: string[] }): Staff {
    const s = this.staff(handle);
    if (patch.expertise) this.setTags('staff', s.id, patch.expertise);
    this.db.run('UPDATE staff SET model=?, account_id=?, persona=?, name=? WHERE id=?',
      patch.model === undefined ? s.model : patch.model || null, patch.account === undefined ? s.account_id : patch.account ? this.account(patch.account).id : null,
      patch.persona === undefined ? s.persona : patch.persona || null, patch.name || s.name, s.id);
    return this.staff(s.id);
  }

  /** What a staff member's next session would run with: their own setting, else their position's, else the host default. */
  runtimeFor(s: Staff, position?: Position): { model: string | null; account: Account | null; provider: 'claude' | 'codex' } {
    const pos = position ?? this.seatsOf(s.id)[0];
    const accountId = s.account_id ?? pos?.account_id ?? null;
    const account = accountId ? this.account(accountId) : null, provider = (account ?? this.defaultAccount())?.provider ?? 'claude';
    // the account decides the runtime; a model inherited from elsewhere that belongs to the other provider is dropped
    const model = [s.model, pos?.model].find(m => m && modelFits(provider, m)) ?? null;
    return { model, account, provider };
  }

  /**
   * What "default" comes to, in words: which account and model a person (or a role, or a fresh worker in a role) would run on
   * and where each comes from. A model nobody set is the account's own default, named when the account has told us what that is.
   */
  explainRuntime(s?: Staff, position?: Position) {
    const pos = position ?? (s ? this.seatsOf(s.id)[0] : undefined);
    const own = s?.account_id ? this.account(s.account_id) : null, fromRole = !own && pos?.account_id ? this.account(pos.account_id) : null;
    const account = own ?? fromRole ?? this.defaultAccount(), provider = account?.provider ?? 'claude';
    const personModel = s?.model && modelFits(provider, s.model) ? s.model : null, roleModel = !personModel && pos?.model && modelFits(provider, pos.model) ? pos.model : null;
    const hostModel = provider === 'codex' ? process.env.HARNESS_CODEX_MODEL : process.env.HARNESS_MODEL;
    const accountDefault = account?.usage_json ? (JSON.parse(account.usage_json) as { default_model?: string }).default_model : undefined;
    return {
      account: account?.name ?? null, provider,
      account_source: own ? 'set on this person' : fromRole ? `from the ${pos!.title} role` : 'the default account',
      model: personModel ?? roleModel ?? hostModel ?? accountDefault ?? null,
      model_source: personModel ? 'set on this person' : roleModel ? `from the ${pos!.title} role` : hostModel ? 'set for the whole host' : `${account?.name ?? 'the account'}'s own default`,
    };
  }

  // ───────────────────────────── decisions asked of someone ─────────────────────────────

  private titleOf(type: string, id: number): string {
    const table = ({ ticket: 'tickets', conversation: 'conversations', kb_article: 'kb_articles', vault: 'vault', project: 'projects' } as Record<string, string>)[type];
    if (!table) return '';
    const row = this.db.get<Record<string, string>>(`SELECT * FROM ${table} WHERE id=?`, id);
    return row?.title ?? row?.name ?? '';
  }

  request(id: number): Request { return this.db.get<Request>('SELECT * FROM requests WHERE id=?', id) ?? fail(`No such request: D-${id}`); }

  /**
   * Ask one person for a decision. The reader has none of the asker's context, so it reads top-down: what the asker is
   * working on, the context that led to the question, the one question, and a few options. The answer comes back as a notice.
   */
  askDecision(p: { by: number; to?: string; working_on: string; why_yours: string; refs?: string[]; situation: string; question: string; options: string[]; ticket_id?: number; session_id?: number }) {
    return this.db.tx(() => {
      const me = this.staff(p.by);
      const target = !p.to || p.to === 'manager' ? this.managersOf(me)[0] ?? this.nearestHuman(me) : p.to === 'human' ? this.nearestHuman(me) : this.staff(p.to);
      if (!target || target.id === me.id) return fail('Nobody to ask: no manager or human found. Name someone with `to` (see staff_list).');
      const options = p.options.map(o => terse(o, 300, 'Option')).filter(Boolean);
      const context = p.situation.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      if (!context) fail('Context cannot be empty');
      if (context.length > 2500) fail(`Context is too long (max 2500 chars, got ${context.length}). Put the detail in a KB article or the ticket and list it under refs.`);
      const refs = (p.refs ?? []).map(r => this.refString(this.resolveRef(r)));
      if (options.length < 2 || options.length > 4) fail('Give two to four options. "Something else" is always offered, so do not add it.');
      const ticketId = p.ticket_id ?? (p.session_id ? this.session(p.session_id).ticket_id : null) ?? undefined;
      const workingOn = terse(p.working_on, 300, 'working_on');
      if (workingOn.length < 15) fail('working_on is too thin. In one or two sentences say what you are working on and for whom: the reader has not seen your session.');
      const id = this.db.insert('INSERT INTO requests (asker_id,to_id,session_id,ticket_id,working_on,why_yours,refs,situation,question,options,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        me.id, target.id, p.session_id ?? null, ticketId ?? null, workingOn, terse(p.why_yours, 300, 'why_yours'), JSON.stringify(refs), context, terse(p.question, LINE, 'Question'), JSON.stringify(options), now());
      // Every request has its own recorded side-chat: the decider can ask questions there before choosing, and the opening message is the request itself.
      const convId = this.openConversation({
        by: me.id, kind: 'decision', title: `Decision D-${id}: ${excerpt(p.question, 110)}`, members: [target.handle], tags: ['decision'], urgent: true,
        about: ticketId ? [`T-${ticketId}`] : [],
        message: `I need a decision from you (D-${id}).\n\nWorking on: ${workingOn}\nWhy it is yours: ${p.why_yours.trim()}\n\n${context}\n\nQuestion: ${p.question.trim()}\n${options.map((o, i) => `${'abcd'[i]}) ${o}`).join('\n')}\n\nAsk me anything here first. To decide, use decision_answer with D-${id}.`,
      });
      this.db.run('UPDATE requests SET conversation_id=? WHERE id=?', convId, id);
      this.emit({ type: 'decision.requested', entity: ['request', id], actor: me.id, urgent: true,
        summary: `@${me.handle} needs a decision (D-${id}${ticketId ? `, T-${ticketId}` : ''}). Working on: ${workingOn} Context: ${excerpt(context, 400)} Question: ${p.question} Options: ${options.map((o, i) => `${'abcd'[i]}) ${o}`).join('  ')}. Answer with decision_answer.` });
      return { request: `D-${id}`, asked: '@' + target.handle, side_chat: `C-${convId}`, note: `The decider may ask you questions in C-${convId} before choosing: answer them there, briefly. The decision itself arrives as a notice. Carry on with anything that does not depend on it, otherwise end your turn and wait.` };
    });
  }

  answerDecision(p: { by: number; id: number; choice?: string; answer?: string }) {
    return this.db.tx(() => {
      const r = this.request(p.id), me = this.staff(p.by);
      if (r.status !== 'open') fail(`D-${r.id} is already ${r.status}.`);
      if (r.to_id !== me.id && !this.canManage(me)) fail(`D-${r.id} was asked of @${this.staff(r.to_id).handle}, not you.`);
      const options = JSON.parse(r.options) as string[], i = p.choice ? 'abcd'.indexOf(p.choice.trim().toLowerCase()[0]) : -1;
      if (p.choice && (i < 0 || i >= options.length)) fail(`No option "${p.choice}". Options: ${options.map((o, n) => `${'abcd'[n]}) ${o}`).join('  ')}`);
      const text = [i >= 0 ? `${'abcd'[i]}) ${options[i]}` : '', (p.answer ?? '').trim()].filter(Boolean).join('. ');
      if (!text) fail('Pick an option, write an answer, or both.');
      this.db.run(`UPDATE requests SET status='answered', answer=?, answered_by=?, answered_at=? WHERE id=?`, terse(text, 600, 'Answer'), me.id, now(), r.id);
      if (r.conversation_id) this.concludeConversation(r.conversation_id, me.id, excerpt(`Decided: ${text}`, 300));
      this.emit({ type: 'decision.answered', entity: ['request', r.id], actor: me.id, urgent: true, notify: [r.asker_id],
        summary: `@${me.handle} decided D-${r.id} ("${excerpt(r.question, 80)}"): ${text}` });
      if (r.ticket_id) this.noteTicket(r.ticket_id, me.id, excerpt(`Decided D-${r.id}: ${text}`, 230));
      return `D-${r.id} answered`;
    });
  }

  withdrawDecision(by: number, id: number) {
    const r = this.request(id);
    if (r.asker_id !== by) fail('Only the person who asked can withdraw a request.');
    this.db.run(`UPDATE requests SET status='withdrawn', answered_at=? WHERE id=? AND status='open'`, now(), id);
    return `D-${id} withdrawn`;
  }

  requestView(r: Request) {
    const asker = this.staff(r.asker_id), t = r.ticket_id ? this.ticket(r.ticket_id) : null;
    return { id: `D-${r.id}`, from: '@' + asker.handle, from_name: asker.name, from_role: this.seatsOf(asker.id).map(p => p.title).join(', '), from_kind: asker.kind,
      from_does: this.seatsOf(asker.id).map(p => p.description).filter(Boolean).join(' '), from_reports_to: this.managersOf(asker).map(m => '@' + m.handle),
      why_yours: r.why_yours, side_chat: r.conversation_id ? `C-${r.conversation_id}` : null, to: '@' + this.staff(r.to_id).handle,
      ticket: t ? `T-${t.id}` : null, ticket_title: t?.title ?? null, ticket_now: t?.now ?? null,
      working_on: r.working_on, context: r.situation,
      refs: (JSON.parse(r.refs || '[]') as string[]).map(ref => { const [type, id] = this.resolveRef(ref); return { ref, title: this.titleOf(type, id) }; }), question: r.question, options: JSON.parse(r.options) as string[], status: r.status, answer: r.answer, asked_at: r.created_at };
  }

  requests(f: { to?: number; asker?: number; open_only?: boolean } = {}) {
    return this.db.all<Request>(`SELECT * FROM requests WHERE (? IS NULL OR to_id=?) AND (? IS NULL OR asker_id=?) AND (?=0 OR status='open') ORDER BY id DESC LIMIT 50`,
      f.to ?? null, f.to ?? null, f.asker ?? null, f.asker ?? null, f.open_only === false ? 0 : 1).map(r => this.requestView(r));
  }

  staff(ref: string | number): Staff {
    const s = typeof ref === 'number'
      ? this.db.get<Staff>('SELECT * FROM staff WHERE id=?', ref)
      : this.db.get<Staff>('SELECT * FROM staff WHERE handle=?', ref.replace(/^@/, '').toLowerCase());
    return s ?? fail(`No such staff member: ${ref}`);
  }

  staffList(includeRetired = false): Staff[] {
    return this.db.all<Staff>(`SELECT * FROM staff ${includeRetired ? '' : "WHERE status='active'"} ORDER BY id`);
  }

  hire(p: { handle: string; name?: string; kind: 'agent' | 'human'; position?: string; persona?: string; manager?: string; by?: number }): Staff {
    return this.db.tx(() => {
      const handle = p.handle.replace(/^@/, '').toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(handle)) fail('Handle must be lowercase letters, digits, - or _');
      if (this.db.get('SELECT 1 FROM staff WHERE handle=?', handle)) fail(`Handle @${handle} is taken`);
      const id = this.db.insert(`INSERT INTO staff (handle,name,kind,manager_id,persona,created_at) VALUES (?,?,?,?,?,?)`,
        handle, p.name ?? handle, p.kind, p.manager ? this.staff(p.manager).id : null, p.persona ?? null, now());
      if (p.position) this.seat(id, p.position);
      this.emit({ type: 'staff.hired', entity: ['staff', id], actor: p.by, summary: `@${handle} joined${p.position ? ` as ${this.position(p.position).title}` : ''}` });
      return this.staff(id);
    });
  }

  retire(staffId: number) {
    this.db.run(`UPDATE staff SET status='retired' WHERE id=?`, staffId);
    this.db.run(`UPDATE seats SET until=? WHERE staff_id=? AND (until IS NULL OR until>?)`, now(), staffId, now());
  }

  /** Put a staff member in a position, optionally until a given time (e.g. a human covering for a day). */
  seat(staffId: number, position: string, opts: { until?: string; note?: string } = {}) {
    const pos = this.position(position);
    if (!this.seatsOf(staffId).some(p => p.id === pos.id))
      this.db.run('INSERT INTO seats (staff_id,position_id,since,until,note) VALUES (?,?,?,?,?)', staffId, pos.id, now(), opts.until ?? null, opts.note ?? null);
    else if (opts.until !== undefined)
      this.db.run('UPDATE seats SET until=? WHERE staff_id=? AND position_id=? AND (until IS NULL OR until>?)', opts.until || null, staffId, pos.id, now());
    return pos;
  }

  unseat(staffId: number, position: string) {
    this.db.run('UPDATE seats SET until=? WHERE staff_id=? AND position_id=? AND (until IS NULL OR until>?)', now(), staffId, this.position(position).id, now());
  }

  seatsOf(staffId: number): Position[] {
    return this.db.all<Position>('SELECT p.* FROM positions p JOIN seats s ON s.position_id=p.id WHERE s.staff_id=? AND (s.until IS NULL OR s.until>?) ORDER BY s.id', staffId, now());
  }

  occupants(positionId: number): Staff[] {
    return this.db.all<Staff>(`SELECT st.* FROM staff st JOIN seats s ON s.staff_id=st.id WHERE s.position_id=? AND (s.until IS NULL OR s.until>?) AND st.status='active' ORDER BY s.id`, positionId, now());
  }

  canManage(s: Staff): boolean { return s.kind === 'human' || this.seatsOf(s.id).some(p => p.can_manage === 1); }

  /** Who this person answers to: an explicit manager, else whoever sits in the positions above theirs. */
  managersOf(s: Staff): Staff[] {
    if (s.manager_id) return [this.staff(s.manager_id)];
    const out = new Map<number, Staff>();
    for (const seat of this.seatsOf(s.id)) {
      let pos: Position | undefined = seat;
      for (let hops = 0; pos?.reports_to && hops < 20; hops++) {   // walk past vacant positions
        const above = this.occupants(pos.reports_to).filter(o => o.id !== s.id);
        if (above.length) { for (const o of above) out.set(o.id, o); break; }
        pos = this.position(pos.reports_to);
      }
    }
    return [...out.values()];
  }

  reportsOf(s: Staff): Staff[] {
    return this.staffList().filter(o => o.id !== s.id && this.managersOf(o).some(m => m.id === s.id));
  }

  nearestHuman(s: Staff): Staff | undefined {
    const seen = new Set<number>([s.id]);
    let frontier = this.managersOf(s);
    while (frontier.length) {
      const human = frontier.find(m => m.kind === 'human');
      if (human) return human;
      const next: Staff[] = [];
      for (const m of frontier) if (!seen.has(m.id)) { seen.add(m.id); next.push(...this.managersOf(m)); }
      frontier = next.filter(m => !seen.has(m.id));
    }
    return this.db.get<Staff>(`SELECT * FROM staff WHERE kind='human' AND status='active' AND id<>? ORDER BY id LIMIT 1`, s.id);
  }

  describeStaff(s: Staff) {
    const sess = this.activeSession(s.id);
    return {
      handle: '@' + s.handle, name: s.name, kind: s.kind, status: s.status,
      positions: this.seatsOf(s.id).map(p => `${p.title} (${p.slug})`),
      ...(s.kind === 'agent' ? (r => ({ model: r.model ?? '(host default)', account: r.account?.name ?? '(host default)' }))(this.runtimeFor(s)) : {}),
      reports_to: this.managersOf(s).map(m => '@' + m.handle),
      expertise: [...new Set([...this.tagsOf('staff', s.id), ...this.seatsOf(s.id).flatMap(p => this.tagsOf('position', p.id))])],
      session: sess ? `S-${sess.id} ${sess.status}` : null,
      working_on: sess?.ticket_id ? `T-${sess.ticket_id}` : null,
    };
  }

  orgChart(): string {
    const positions = this.positions(), lines: string[] = [];
    const walk = (parent: number | null, depth: number) => {
      for (const p of positions.filter(x => x.reports_to === parent)) {
        const who = this.occupants(p.id).map(s => `@${s.handle}${s.kind === 'human' ? ' (human)' : ''}`);
        lines.push(`${'  '.repeat(depth)}- ${p.title} [${p.slug}${p.kind === 'worker' ? ', worker pool' : ''}]: ${who.join(', ') || 'vacant'}`);
        walk(p.id, depth + 1);
      }
    };
    walk(null, 0);
    return lines.join('\n') || '(no positions defined)';
  }

  // ───────────────────────────── tags ─────────────────────────────

  setTags(type: string, id: number, tags: string[]) {
    this.db.run('DELETE FROM taggings WHERE entity_type=? AND entity_id=?', type, id);
    this.addTags(type, id, tags);
  }

  addTags(type: string, id: number, tags: string[]) {
    for (const t of new Set(tags.map(normTag).filter(Boolean))) {
      this.db.run('INSERT OR IGNORE INTO tags (name) VALUES (?)', t);
      this.db.run('INSERT OR IGNORE INTO taggings (tag_id,entity_type,entity_id) SELECT id,?,? FROM tags WHERE name=?', type, id, t);
    }
    if (type === 'conversation') this.syncConvIndex(id);
  }

  tagsOf(type: string, id: number): string[] {
    return this.db.all<{ name: string }>(
      'SELECT name FROM tags JOIN taggings ON tag_id=tags.id WHERE entity_type=? AND entity_id=? ORDER BY name', type, id).map(r => r.name);
  }

  /** SQL fragment selecting entity ids carrying ALL the given tags. */
  private taggedIds(type: string, tags: string[]): string {
    const names = [...new Set(tags.map(normTag))];
    return `(SELECT entity_id FROM taggings JOIN tags ON tag_id=tags.id WHERE entity_type='${type}'
             AND name IN (${names.map(t => `'${t.replace(/'/g, "''")}'`).join(',')}) GROUP BY entity_id HAVING COUNT(*)=${names.length})`;
  }

  tagCloud() {
    return this.db.all(`SELECT name AS tag, COUNT(*) AS uses, group_concat(DISTINCT entity_type) AS on_types
                        FROM tags JOIN taggings ON tag_id=tags.id GROUP BY name ORDER BY uses DESC, name`);
  }

  // ───────────────────────────── events / notices ─────────────────────────────

  /** Record an event and fan it out as notices to explicit recipients and matching subscribers. */
  emit(e: {
    type: string; entity: EntityRef; actor?: number; summary: string; notify?: (number | null | undefined)[];
    urgent?: boolean; tags?: string[]; project_id?: number | null;
  }): number {
    const [etype, eid] = e.entity;
    const eventId = this.db.insert('INSERT INTO events (type,entity_type,entity_id,actor_id,summary,payload,created_at) VALUES (?,?,?,?,?,?,?)',
      e.type, etype, eid, e.actor ?? null, e.summary, JSON.stringify({ tags: e.tags ?? [] }), now());
    const targets: [string, string][] = [[etype, String(eid)], ['event_type', e.type], ['event_type', e.type.split('.')[0] + '.*'], ['event_type', '*']];
    if (e.actor) targets.push(['staff', String(e.actor)]);
    if (e.project_id) targets.push(['project', String(e.project_id)]);
    for (const t of e.tags ?? []) targets.push(['tag', normTag(t)]);
    const recipients = new Set<number>();
    for (const n of e.notify ?? []) if (n) recipients.add(n);
    for (const [tt, tv] of targets)
      for (const r of this.db.all<{ staff_id: number }>('SELECT staff_id FROM subscriptions WHERE target_type=? AND target=?', tt, tv)) recipients.add(r.staff_id);
    if (e.actor) recipients.delete(e.actor);
    for (const sid of recipients) {
      if (this.db.get<Staff>('SELECT status FROM staff WHERE id=?', sid)?.status !== 'active') continue;
      this.db.run('INSERT INTO notices (staff_id,event_id,urgent,body,created_at) VALUES (?,?,?,?,?)', sid, eventId, e.urgent ? 1 : 0, e.summary, now());
    }
    return eventId;
  }

  subscribe(staffId: number, targetType: string, target: string): string {
    let key: string;
    switch (targetType) {
      case 'ticket': case 'conversation': case 'kb_article': case 'project': {
        const prefix = ({ ticket: 'T-', conversation: 'C-', kb_article: 'kb:', project: 'P:' } as Record<string, string>)[targetType];
        const [type, id] = this.resolveRef(/^[A-Za-z]+[:-]/.test(target) ? target : prefix + target);
        if (type !== targetType) fail(`${target} is not a ${targetType}`);
        key = String(id); break;
      }
      case 'staff': key = String(this.staff(target).id); break;
      case 'tag': key = normTag(target); break;
      case 'event_type': key = target; break;
      default: return fail(`Unknown subscription target type: ${targetType}`);
    }
    this.db.run('INSERT OR IGNORE INTO subscriptions (staff_id,target_type,target,created_at) VALUES (?,?,?,?)', staffId, targetType, key, now());
    return `Subscribed to ${targetType} ${target}`;
  }

  unsubscribe(staffId: number, subscriptionId: number) {
    this.db.run('DELETE FROM subscriptions WHERE id=? AND staff_id=?', subscriptionId, staffId);
  }

  subscriptions(staffId: number) {
    return this.db.all<{ id: number; target_type: string; target: string }>('SELECT id, target_type, target FROM subscriptions WHERE staff_id=? ORDER BY id', staffId)
      .map(s => ({ id: s.id, target_type: s.target_type,
        target: ['ticket', 'conversation', 'kb_article', 'project'].includes(s.target_type) ? this.refString([s.target_type, Number(s.target)])
          : s.target_type === 'staff' ? '@' + this.staff(Number(s.target)).handle : s.target }));
  }

  inbox(staffId: number, opts: { include_read?: boolean; limit?: number } = {}) {
    return this.db.all<{ id: number; urgent: number; body: string; created_at: string; read: number; type: string }>(
      `SELECT n.id, n.urgent, n.body, n.created_at, n.read_at IS NOT NULL AS read, e.type
       FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? ${opts.include_read ? '' : 'AND n.read_at IS NULL'}
       ORDER BY n.id DESC LIMIT ?`, staffId, opts.limit ?? 50);
  }

  markRead(staffId: number, ids?: number[]) {
    if (!ids) this.db.run('UPDATE notices SET read_at=? WHERE staff_id=? AND read_at IS NULL', now(), staffId);
    else for (const id of ids) this.db.run('UPDATE notices SET read_at=? WHERE id=? AND staff_id=?', now(), id, staffId);
  }

  /** Host side: collect a staff member's undelivered notices and mark them delivered and read. */
  takeNotices(staffId: number): { id: number; urgent: number; body: string; created_at: string }[] {
    return this.db.tx(() => {
      const rows = this.db.all<any>('SELECT id, urgent, body, created_at FROM notices WHERE staff_id=? AND delivered_at IS NULL ORDER BY urgent DESC, id', staffId);
      this.db.run('UPDATE notices SET delivered_at=?, read_at=? WHERE staff_id=? AND delivered_at IS NULL', now(), now(), staffId);
      return rows;
    });
  }

  recentEvents(limit = 30, type?: string) {
    return this.db.all(`SELECT id, type, summary, created_at FROM events ${type ? 'WHERE type LIKE ?' : ''} ORDER BY id DESC LIMIT ${Math.min(Number(limit) || 30, 200)}`,
      ...(type ? [type.replace(/\*/g, '%')] : []));
  }

  // ───────────────────────────── side-context ─────────────────────────────

  /** scope "me" = personal notes (only the owner writes); a position slug = notes shared by that position's occupants. */
  private ctxOwner(by: Staff, scope: string): [string, number] {
    if (scope === 'me') return ['staff', by.id];
    const pos = this.position(scope);
    if (!this.seatsOf(by.id).some(p => p.id === pos.id) && !this.canManage(by)) fail(`You are not seated in ${pos.slug}, so you cannot edit its context.`);
    return ['position', pos.id];
  }

  ctxSet(by: Staff, scope: string, key: string, value: string) {
    if (value.length > CTX_MAX) fail(`Side-context values are capped at ${CTX_MAX} characters. Put longer material in the knowledge base and keep a pointer here.`);
    const [type, id] = this.ctxOwner(by, scope);
    this.db.run(`INSERT INTO context (owner_type,owner_id,key,value,updated_by,updated_at) VALUES (?,?,?,?,?,?)
                 ON CONFLICT (owner_type,owner_id,key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
      type, id, terse(key, 60, 'Context key'), value, by.id, now());
  }

  ctxDelete(by: Staff, scope: string, key: string) {
    const [type, id] = this.ctxOwner(by, scope);
    this.db.run('DELETE FROM context WHERE owner_type=? AND owner_id=? AND key=?', type, id, key);
  }

  ctxList(ownerType: 'staff' | 'position', ownerId: number) {
    return this.db.all<{ key: string; value: string; updated_at: string; updated_by: string }>(
      `SELECT c.key, c.value, c.updated_at, '@'||s.handle AS updated_by FROM context c JOIN staff s ON s.id=c.updated_by
       WHERE c.owner_type=? AND c.owner_id=? ORDER BY c.key`, ownerType, ownerId);
  }

  // ───────────────────────────── conversations ─────────────────────────────

  conversation(id: number): Conversation {
    return this.db.get<Conversation>('SELECT * FROM conversations WHERE id=?', id) ?? fail(`No such conversation: C-${id}`);
  }

  members(convId: number): Staff[] {
    return this.db.all<Staff>('SELECT s.* FROM staff s JOIN conversation_members m ON m.staff_id=s.id WHERE m.conversation_id=? ORDER BY m.joined_at', convId);
  }

  private joinConv(convId: number, staffId: number) {
    this.db.run('INSERT OR IGNORE INTO conversation_members (conversation_id,staff_id,joined_at) VALUES (?,?,?)', convId, staffId, now());
  }

  private syncConvIndex(convId: number) {
    const c = this.db.get<Conversation>('SELECT * FROM conversations WHERE id=?', convId);
    if (!c) return;
    this.db.run('DELETE FROM conv_fts WHERE rowid=?', convId);
    this.db.run('INSERT INTO conv_fts (rowid,title,agenda,summary,tags) VALUES (?,?,?,?,?)', convId, c.title, c.agenda, c.summary ?? '', this.tagsOf('conversation', convId).join(' '));
  }

  openConversation(p: {
    by: number; title?: string; agenda?: string; kind?: 'chat' | 'escalation' | 'decision'; members: string[];
    message?: string; tags?: string[]; about?: string[]; urgent?: boolean;
  }): number {
    return this.db.tx(() => {
      const others = [...new Set(p.members.map(h => this.staff(h).id))].filter(id => id !== p.by);
      if (!others.length) fail('A conversation needs at least one other member');
      const kind = p.kind ?? 'chat';
      // untitled chats are named after the people in them
      const title = p.title?.trim() || (others.length === 1 ? `@${this.staff(p.by).handle} ↔ @${this.staff(others[0]).handle}` : [p.by, ...others].map(id => '@' + this.staff(id).handle).join(', '));
      const id = this.db.insert('INSERT INTO conversations (title,agenda,kind,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)',
        title, p.agenda ?? '', kind, p.by, now(), now());
      for (const m of [p.by, ...others]) this.joinConv(id, m);
      this.setTags('conversation', id, p.tags ?? []);
      this.syncConvIndex(id);
      for (const ref of p.about ?? []) this.addLink(`C-${id}`, ref, p.by);
      if (p.message) this.post(id, p.by, p.message, p.urgent);
      else this.emit({ type: 'conversation.opened', entity: ['conversation', id], actor: p.by, notify: others, tags: p.tags, urgent: p.urgent,
        summary: `@${this.staff(p.by).handle} opened ${kind} C-${id} "${title}" with you${p.agenda ? ` — agenda: ${excerpt(p.agenda, 300)}` : ''}` });
      return id;
    });
  }

  post(convId: number, authorId: number, body: string, urgent = false): number {
    return this.db.tx(() => {
      const c = this.conversation(convId);
      this.joinConv(convId, authorId);
      const id = this.db.insert('INSERT INTO messages (conversation_id,author_id,body,created_at) VALUES (?,?,?,?)', convId, authorId, body, now());
      this.db.run('INSERT INTO messages_fts (rowid, body) VALUES (?,?)', id, body);
      this.db.run(`UPDATE conversations SET updated_at=?, status='open' WHERE id=?`, now(), convId);   // posting reopens a concluded conversation
      this.db.run('UPDATE conversation_members SET last_read_id=? WHERE conversation_id=? AND staff_id=?', id, convId, authorId);
      const mentioned = [...body.matchAll(/@([a-z0-9][a-z0-9_-]*)/g)].map(m => this.db.get<{ id: number }>('SELECT id FROM staff WHERE handle=?', m[1])?.id);
      this.emit({
        type: 'message.posted', entity: ['conversation', convId], actor: authorId, urgent, tags: this.tagsOf('conversation', convId),
        notify: [...this.members(convId).map(m => m.id), ...mentioned],
        summary: `@${this.staff(authorId).handle} in C-${convId} "${c.title}": ${excerpt(body, 700)}`,
      });
      return id;
    });
  }

  invite(convId: number, by: number, handles: string[]) {
    const c = this.conversation(convId);
    const added = handles.map(h => this.staff(h)).filter(s => !this.db.get('SELECT 1 FROM conversation_members WHERE conversation_id=? AND staff_id=?', convId, s.id));
    for (const s of added) this.joinConv(convId, s.id);
    if (added.length) this.emit({ type: 'conversation.invited', entity: ['conversation', convId], actor: by, notify: added.map(s => s.id),
      summary: `@${this.staff(by).handle} invited you to C-${convId} "${c.title}". Catch up with conv_read.` });
    return added.map(s => '@' + s.handle);
  }

  /** Edit a conversation's title, agenda or tags so it stays discoverable. */
  editConversation(convId: number, patch: { title?: string; agenda?: string; tags?: string[] }) {
    const c = this.conversation(convId);
    this.db.run('UPDATE conversations SET title=?, agenda=? WHERE id=?', patch.title ?? c.title, patch.agenda ?? c.agenda, convId);
    if (patch.tags) this.setTags('conversation', convId, patch.tags);
    this.syncConvIndex(convId);
  }

  readConversation(convId: number, readerId: number, opts: { after_id?: number; before_id?: number; limit?: number } = {}) {
    const c = this.conversation(convId);
    let msgs = this.db.all<{ id: number; author: string; at: string; body: string }>(
      `SELECT m.id, '@'||s.handle AS author, m.created_at AS at, m.body FROM messages m JOIN staff s ON s.id=m.author_id
       WHERE m.conversation_id=? AND m.id>? AND m.id<? ORDER BY m.id ${opts.after_id ? 'ASC' : 'DESC'} LIMIT ?`,
      convId, opts.after_id ?? 0, opts.before_id ?? Number.MAX_SAFE_INTEGER, Math.min(opts.limit ?? 40, 200));
    if (!opts.after_id) msgs = msgs.reverse();
    if (msgs.length) this.db.run('UPDATE conversation_members SET last_read_id=MAX(last_read_id,?) WHERE conversation_id=? AND staff_id=?', msgs[msgs.length - 1].id, convId, readerId);
    return {
      id: `C-${c.id}`, title: c.title, kind: c.kind, status: c.status, agenda: c.agenda || null, summary: c.summary,
      tags: this.tagsOf('conversation', convId), members: this.members(convId).map(m => '@' + m.handle), about: this.linksOf('conversation', convId),
      total_messages: this.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE conversation_id=?', convId)!.n,
      messages: msgs,
    };
  }

  listConversations(opts: { member?: number; kind?: string; status?: string; tags?: string[]; limit?: number }) {
    const where = ['1=1'], params: (string | number)[] = [];
    if (opts.member) { where.push('EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)'); params.push(opts.member); }
    if (opts.kind) { where.push('c.kind=?'); params.push(opts.kind); }
    if (opts.status) { where.push('c.status=?'); params.push(opts.status); }
    if (opts.tags?.length) where.push(`c.id IN ${this.taggedIds('conversation', opts.tags)}`);
    return this.db.all<any>(
      `SELECT c.id, c.title, c.kind, c.status, c.updated_at, c.summary, (SELECT COUNT(*) FROM messages WHERE conversation_id=c.id) AS messages
       FROM conversations c WHERE ${where.join(' AND ')} ORDER BY c.updated_at DESC LIMIT ?`, ...params, opts.limit ?? 30)
      .map(r => ({ ...r, id: `C-${r.id}`, tags: this.tagsOf('conversation', r.id), members: this.members(r.id).map(m => '@' + m.handle) }));
  }

  concludeConversation(convId: number, by: number, summary: string) {
    const c = this.conversation(convId);
    this.db.run(`UPDATE conversations SET status='concluded', summary=?, updated_at=? WHERE id=?`, summary, now(), convId);
    this.syncConvIndex(convId);
    this.emit({ type: 'conversation.concluded', entity: ['conversation', convId], actor: by, notify: this.members(convId).map(m => m.id),
      tags: this.tagsOf('conversation', convId), summary: `C-${convId} "${c.title}" concluded by @${this.staff(by).handle}. Outcome: ${excerpt(summary, 500)}` });
  }

  // ───────────────────────────── knowledge base ─────────────────────────────

  kbArticle(slug: string) {
    return this.db.get<{ id: number; slug: string; title: string; body: string; version: number; created_by: number; updated_by: number; archived: number; created_at: string; updated_at: string }>(
      'SELECT * FROM kb_articles WHERE slug=?', slug.replace(/^kb:/i, '')) ?? fail(`No such knowledge base article: ${slug}`);
  }

  kbWrite(p: { by: number; slug?: string; title?: string; body?: string; tags?: string[]; note?: string; about?: string[] }) {
    return this.db.tx(() => {
      if (p.body && p.body.length > KB_MAX) fail(`Articles are short by design (max ${KB_MAX} chars, got ${p.body.length}). Split it into focused articles that reference each other.`);
      const wanted = p.slug?.replace(/^kb:/i, '');
      const existing = wanted ? this.db.get<{ id: number }>('SELECT id FROM kb_articles WHERE slug=?', wanted) : undefined;
      let id: number, slug: string, version: number;
      if (existing) {
        const a = this.kbArticle(wanted!);
        id = a.id; slug = a.slug; version = a.version + 1;
        this.db.run('UPDATE kb_articles SET title=?, body=?, version=?, updated_by=?, updated_at=?, archived=0 WHERE id=?', p.title ?? a.title, p.body ?? a.body, version, p.by, now(), id);
        if (p.tags) this.setTags('kb_article', id, p.tags);
      } else {
        if (!p.title || !p.body) fail('A new article needs both title and body');
        const base = slugify(wanted ?? p.title!);
        slug = base;
        for (let n = 2; this.db.get('SELECT 1 FROM kb_articles WHERE slug=?', slug); n++) slug = `${base}-${n}`;
        version = 1;
        id = this.db.insert('INSERT INTO kb_articles (slug,title,body,created_by,updated_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', slug, p.title!, p.body!, p.by, p.by, now(), now());
        this.setTags('kb_article', id, p.tags ?? []);
      }
      const a = this.kbArticle(slug), tags = this.tagsOf('kb_article', id);
      this.db.run('INSERT INTO kb_revisions (article_id,version,title,body,author_id,note,created_at) VALUES (?,?,?,?,?,?,?)', id, version, a.title, a.body, p.by, p.note ?? null, now());
      this.db.run('DELETE FROM kb_fts WHERE rowid=?', id);
      this.db.run('INSERT INTO kb_fts (rowid,title,body,tags) VALUES (?,?,?,?)', id, a.title, a.body, tags.join(' '));
      for (const ref of p.about ?? []) this.addLink(`kb:${slug}`, ref, p.by);
      this.emit({ type: version === 1 ? 'kb.created' : 'kb.updated', entity: ['kb_article', id], actor: p.by, tags,
        summary: `KB kb:${slug} "${a.title}" ${version === 1 ? 'created' : `updated to v${version}`} by @${this.staff(p.by).handle} [${tags.join(', ')}]${p.note ? ` — ${excerpt(p.note, 200)}` : ''}` });
      return { slug: `kb:${slug}`, version, tags };
    });
  }

  kbRead(slug: string, version?: number) {
    const a = this.kbArticle(slug);
    const rev = version ? this.db.get<{ title: string; body: string }>('SELECT title, body FROM kb_revisions WHERE article_id=? AND version=?', a.id, version) ?? fail(`kb:${a.slug} has no version ${version}`) : a;
    return {
      slug: `kb:${a.slug}`, title: rev.title, version: version ?? a.version, latest_version: a.version, tags: this.tagsOf('kb_article', a.id),
      updated_at: a.updated_at, updated_by: '@' + this.staff(a.updated_by).handle, archived: !!a.archived, related: this.linksOf('kb_article', a.id), body: rev.body,
    };
  }

  kbHistory(slug: string) {
    return this.db.all(`SELECT r.version, '@'||s.handle AS author, r.note, r.created_at FROM kb_revisions r JOIN staff s ON s.id=r.author_id WHERE article_id=? ORDER BY version DESC`, this.kbArticle(slug).id);
  }

  kbArchive(slug: string, by: number) {
    const a = this.kbArticle(slug);
    this.db.run('UPDATE kb_articles SET archived=1, updated_at=? WHERE id=?', now(), a.id);
    this.emit({ type: 'kb.archived', entity: ['kb_article', a.id], actor: by, tags: this.tagsOf('kb_article', a.id), summary: `KB kb:${a.slug} archived by @${this.staff(by).handle}` });
  }

  /** One search over the knowledge base and conversation history, by text and/or shared tags. */
  search(opts: { query?: string; tags?: string[]; in?: ('kb' | 'conversations')[]; limit?: number }) {
    const limit = opts.limit ?? 8, q = opts.query ? ftsQuery(opts.query) : '', tags = opts.tags?.length ? opts.tags : undefined;
    const scope = opts.in?.length ? opts.in : ['kb', 'conversations'];
    const out: { articles?: unknown[]; conversations?: unknown[]; messages?: unknown[] } = {};
    if (scope.includes('kb')) {
      const tagFilter = tags ? `AND a.id IN ${this.taggedIds('kb_article', tags)}` : '';
      const rows = q
        ? this.db.all<any>(`SELECT a.id, a.slug, a.title, a.updated_at, snippet(kb_fts, 1, '«', '»', '…', 30) AS snippet FROM kb_fts JOIN kb_articles a ON a.id=kb_fts.rowid
             WHERE kb_fts MATCH ? AND a.archived=0 ${tagFilter} ORDER BY bm25(kb_fts, 8.0, 1.0, 4.0) LIMIT ?`, q, limit)
        : this.db.all<any>(`SELECT a.id, a.slug, a.title, a.updated_at, substr(a.body,1,160) AS snippet FROM kb_articles a WHERE a.archived=0 ${tagFilter} ORDER BY a.updated_at DESC LIMIT ?`, limit);
      out.articles = rows.map(r => ({ ref: `kb:${r.slug}`, title: r.title, tags: this.tagsOf('kb_article', r.id), updated_at: day(r.updated_at), snippet: r.snippet }));
    }
    if (scope.includes('conversations')) {
      const tagFilter = tags ? `AND c.id IN ${this.taggedIds('conversation', tags)}` : '';
      const convs = q
        ? this.db.all<any>(`SELECT c.* FROM conv_fts JOIN conversations c ON c.id=conv_fts.rowid WHERE conv_fts MATCH ? ${tagFilter} ORDER BY rank LIMIT ?`, q, limit)
        : this.db.all<any>(`SELECT c.* FROM conversations c WHERE 1=1 ${tagFilter} ORDER BY c.updated_at DESC LIMIT ?`, limit);
      out.conversations = convs.map(c => ({ ref: `C-${c.id}`, title: c.title, kind: c.kind, status: c.status, tags: this.tagsOf('conversation', c.id),
        members: this.members(c.id).map(m => '@' + m.handle), updated_at: day(c.updated_at), agenda: c.agenda || undefined, summary: c.summary ?? undefined }));
      if (q) out.messages = this.db.all(
        `SELECT 'C-'||c.id AS ref, c.title, m.id AS message_id, '@'||s.handle AS author, substr(m.created_at,1,10) AS at, snippet(messages_fts, 0, '«', '»', '…', 24) AS snippet
         FROM messages_fts JOIN messages m ON m.id=messages_fts.rowid JOIN conversations c ON c.id=m.conversation_id JOIN staff s ON s.id=m.author_id
         WHERE messages_fts MATCH ? ${tagFilter} ORDER BY rank LIMIT ?`, q, limit);
    }
    return out;
  }

  // ───────────────────────────── who knows what ─────────────────────────────

  /**
   * Who already holds context on a topic, and what is already written down about it. Evidence, strongest first:
   * declared expertise (on the person or their position), KB authorship, project leadership, tickets worked, discussions joined.
   */
  whoKnows(topic: string, askerId?: number, limit = 5) {
    const q = ftsQuery(topic), words = [...new Set((topic.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []))];
    const score = new Map<number, { n: number; why: string[] }>();
    const add = (id: number | null | undefined, weight: number, why: string) => {
      if (!id || id === askerId) return;
      const e = score.get(id) ?? { n: 0, why: [] };
      e.n += weight; if (!e.why.includes(why)) e.why.push(why);
      score.set(id, e);
    };
    for (const w of words) {
      for (const r of this.db.all<{ entity_type: string; entity_id: number }>(
        `SELECT entity_type, entity_id FROM taggings JOIN tags ON tag_id=tags.id WHERE name=? AND entity_type IN ('staff','position')`, normTag(w))) {
        if (r.entity_type === 'staff') add(r.entity_id, 6, `lists "${w}" as expertise`);
        else for (const o of this.occupants(r.entity_id)) add(o.id, 5, `${this.position(r.entity_id).title} covers "${w}"`);
      }
      for (const p of this.db.all<Project>(`SELECT * FROM projects WHERE slug LIKE ? OR name LIKE ?`, `%${w}%`, `%${w}%`)) add(p.lead_id, 4, `leads P:${p.slug}`);
    }
    const articles = q ? this.db.all<{ id: number; slug: string; title: string }>(
      `SELECT a.id, a.slug, a.title FROM kb_fts JOIN kb_articles a ON a.id=kb_fts.rowid WHERE kb_fts MATCH ? AND a.archived=0 ORDER BY bm25(kb_fts, 8.0, 1.0, 4.0) LIMIT 6`, q) : [];
    for (const a of articles)
      for (const r of this.db.all<{ author_id: number }>('SELECT DISTINCT author_id FROM kb_revisions WHERE article_id=?', a.id)) add(r.author_id, 3, `wrote kb:${a.slug}`);
    const like = words.filter(w => w.length >= 4);
    const tickets = like.length ? this.db.all<Ticket>(
      `SELECT * FROM tickets WHERE ${like.map(() => '(title LIKE ? OR brief LIKE ?)').join(' OR ')} ORDER BY updated_at DESC LIMIT 12`, ...like.flatMap(w => [`%${w}%`, `%${w}%`])) : [];
    for (const t of tickets) { add(t.assignee_id, 2, `worked T-${t.id} "${excerpt(t.title, 50)}"`); add(t.owner_id, 1, `owns T-${t.id}`); }
    if (q) for (const c of this.db.all<{ id: number }>(`SELECT rowid AS id FROM conv_fts WHERE conv_fts MATCH ? ORDER BY rank LIMIT 6`, q))
      for (const m of this.members(c.id)) add(m.id, 1, `took part in C-${c.id}`);
    const people = [...score.entries()].map(([id, e]) => ({ s: this.staff(id), ...e })).filter(x => x.s.status === 'active')
      .sort((a, b) => b.n - a.n).slice(0, limit)
      .map(x => ({ who: '@' + x.s.handle, kind: x.s.kind, positions: this.seatsOf(x.s.id).map(p => p.title), because: x.why.slice(0, 4) }));
    return {
      already_written: articles.slice(0, 4).map(a => `kb:${a.slug} "${a.title}"`),
      past_work: tickets.filter(t => closed(t.status)).slice(0, 4).map(t => `T-${t.id} "${excerpt(t.title, 60)}" (${t.status})`),
      people,
    };
  }

  expertiseOf(type: 'staff' | 'position', id: number) { return this.tagsOf(type, id); }

  // ───────────────────────────── projects ─────────────────────────────

  project(ref: string | number): Project {
    const p = typeof ref === 'number' ? this.db.get<Project>('SELECT * FROM projects WHERE id=?', ref)
      : this.db.get<Project>('SELECT * FROM projects WHERE slug=?', ref.replace(/^(p|project):/i, ''));
    return p ?? fail(`No such project: ${ref}`);
  }

  /** Create or update a project. `now` and `health` are the at-a-glance status a project manager maintains. */
  defineProject(p: { by: number; slug: string; name?: string; description?: string; lead?: string; now?: string; health?: string; status?: string }): Project {
    const slug = slugify(p.slug.replace(/^(p|project):/i, ''));
    const existing = this.db.get<Project>('SELECT * FROM projects WHERE slug=?', slug);
    if (!existing) {
      if (!p.name) fail('A new project needs a name');
      this.db.run('INSERT INTO projects (slug,name,description,lead_id,now,health,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
        slug, p.name!, p.description ?? '', p.lead ? this.staff(p.lead).id : p.by, p.now ? terse(p.now, LINE, 'now') : '', p.health ?? 'green', now(), now());
      return this.project(slug);
    }
    this.db.run('UPDATE projects SET name=?, description=?, lead_id=?, now=?, health=?, status=?, updated_at=? WHERE id=?',
      p.name ?? existing.name, p.description ?? existing.description, p.lead ? this.staff(p.lead).id : existing.lead_id,
      p.now !== undefined ? terse(p.now, LINE, 'now') : existing.now, p.health ?? existing.health, p.status ?? existing.status, now(), existing.id);
    if ((p.health && p.health !== existing.health) || (p.now !== undefined && p.now !== existing.now))
      this.emit({ type: 'project.status', entity: ['project', existing.id], actor: p.by, project_id: existing.id, notify: [existing.lead_id], urgent: p.health === 'red',
        summary: `P:${slug} is ${p.health ?? existing.health}: ${p.now ?? existing.now}` });
    return this.project(slug);
  }

  setMilestone(p: { by: number; project: string; id?: number; title?: string; due_at?: string; status?: string }) {
    const proj = this.project(p.project);
    if (!p.id) {
      const id = this.db.insert('INSERT INTO milestones (project_id,title,due_at,created_at) VALUES (?,?,?,?)', proj.id, terse(p.title ?? '', LINE, 'Milestone title'), p.due_at ?? null, now());
      return `M-${id} added to P:${proj.slug}`;
    }
    const m = this.db.get<any>('SELECT * FROM milestones WHERE id=? AND project_id=?', p.id, proj.id) ?? fail(`P:${proj.slug} has no milestone M-${p.id}`);
    this.db.run('UPDATE milestones SET title=?, due_at=?, status=? WHERE id=?', p.title ?? m.title, p.due_at === undefined ? m.due_at : p.due_at || null, p.status ?? m.status, p.id);
    this.emit({ type: 'project.milestone', entity: ['project', proj.id], actor: p.by, project_id: proj.id, notify: [proj.lead_id],
      summary: `P:${proj.slug} milestone M-${p.id} "${p.title ?? m.title}": ${p.status ?? m.status}${p.due_at ? `, due ${p.due_at}` : ''}` });
    return `M-${p.id} updated`;
  }

  /** At-a-glance project view: status line, milestones with progress, scope/risk items, open tickets by due date. */
  renderProject(ref: string): string {
    const p = this.project(ref), out: string[] = [];
    out.push(`P:${p.slug} ${p.name} — ${p.health}${p.status !== 'active' ? ` · ${p.status}` : ''} · lead ${this.handleOf(p.lead_id) ?? 'none'}`);
    if (p.now) out.push(`Now: ${p.now}`);
    if (p.description) out.push(excerpt(p.description, 400));
    const milestones = this.db.all<any>('SELECT * FROM milestones WHERE project_id=? ORDER BY due_at IS NULL, due_at, id', p.id);
    if (milestones.length) out.push('Milestones');
    for (const m of milestones) {
      const c = this.db.get<{ total: number; done: number }>(`SELECT COUNT(*) total, COALESCE(SUM(status='done'),0) done FROM tickets WHERE milestone_id=? AND status<>'cancelled'`, m.id)!;
      out.push(`  ${m.status === 'done' ? '[x]' : m.status === 'dropped' ? '[~]' : '[ ]'} M-${m.id} ${m.title}${m.due_at ? ` · due ${day(m.due_at)}` : ''} · ${c.done}/${c.total} tickets done`);
    }
    out.push(...this.renderItems('project', p.id));
    const counts = this.db.all<{ status: string; n: number }>('SELECT status, COUNT(*) n FROM tickets WHERE project_id=? GROUP BY status', p.id);
    out.push(`Tickets: ${counts.map(c => `${c.n} ${c.status}`).join(', ') || 'none'}`);
    for (const t of this.listTickets({ project: p.slug, open_only: true, limit: 60 })) out.push('  ' + t);
    const links = this.linksOf('project', p.id);
    if (links.length) out.push('Linked: ' + links.join('; '));
    return out.join('\n');
  }

  listProjects() {
    return this.db.all<Project>(`SELECT * FROM projects ORDER BY status<>'active', id`).map(p => `P:${p.slug} ${p.name} — ${p.health} · ${p.status} · lead ${this.handleOf(p.lead_id) ?? 'none'}${p.now ? ` · ${p.now}` : ''}`);
  }

  // ───────────────────────────── ticket templates ─────────────────────────────

  defineTemplate(p: { slug: string; name?: string; kind?: string; brief?: string; tags?: string[]; items?: { kind: string; text: string }[] }) {
    const slug = slugify(p.slug), existing = this.db.get<any>('SELECT * FROM ticket_templates WHERE slug=?', slug);
    const items = p.items?.map(i => ({ kind: i.kind, text: terse(i.text, LINE, 'Template item') }));
    if (!existing) this.db.run('INSERT INTO ticket_templates (slug,name,kind,brief,tags,items,created_at) VALUES (?,?,?,?,?,?,?)',
      slug, p.name ?? slug, p.kind ?? 'task', p.brief ?? '', JSON.stringify(p.tags ?? []), JSON.stringify(items ?? []), now());
    else this.db.run('UPDATE ticket_templates SET name=?, kind=?, brief=?, tags=?, items=? WHERE id=?', p.name ?? existing.name, p.kind ?? existing.kind,
      p.brief ?? existing.brief, p.tags ? JSON.stringify(p.tags) : existing.tags, items ? JSON.stringify(items) : existing.items, existing.id);
    return slug;
  }

  templates() {
    return this.db.all<any>('SELECT * FROM ticket_templates ORDER BY slug').map(t => ({ slug: t.slug, name: t.name, kind: t.kind, brief: t.brief, tags: JSON.parse(t.tags), items: JSON.parse(t.items) }));
  }

  // ───────────────────────────── tickets ─────────────────────────────

  ticket(id: number): Ticket { return this.db.get<Ticket>('SELECT * FROM tickets WHERE id=?', id) ?? fail(`No such ticket: T-${id}`); }

  private watchers(t: Ticket) { return [t.owner_id, t.assignee_id, t.created_by]; }
  private handleOf(id: number | null) { return id ? '@' + this.staff(id).handle : null; }
  private logTicket(id: number, by: number, kind: 'note' | 'change', body: string) {
    this.db.run('INSERT INTO ticket_log (ticket_id,author_id,kind,body,created_at) VALUES (?,?,?,?,?)', id, by, kind, excerpt(body, LOG_LINE), now());
    this.db.run('UPDATE tickets SET updated_at=? WHERE id=?', now(), id);
  }

  createTicket(p: {
    by: number; title: string; kind?: string; brief?: string; template?: string; owner?: string; assignee?: string; project?: string;
    milestone?: number; parent?: number; priority?: string; due_at?: string; tags?: string[]; workdirs?: string[]; depends_on?: number[];
    items?: { kind: string; text: string }[]; origin_ticket?: number; origin_session?: number;
  }): number {
    return this.db.tx(() => {
      const tpl = p.template ? this.db.get<any>('SELECT * FROM ticket_templates WHERE slug=?', p.template) ?? fail(`No such ticket template: ${p.template}. See template_list.`) : undefined;
      const kind = p.kind ?? tpl?.kind ?? 'task';
      const parent = p.parent ? this.ticket(p.parent) : undefined;
      const projectId = p.project ? this.project(p.project).id : parent?.project_id ?? (p.origin_ticket ? this.ticket(p.origin_ticket).project_id : null);
      // issues land in the backlog unowned, waiting for triage; everything else is owned by its creator unless told otherwise
      const owner = p.owner ? this.staff(p.owner).id : kind === 'issue' ? null : p.by;
      const id = this.db.insert(
        `INSERT INTO tickets (kind,project_id,milestone_id,parent_id,template_id,title,brief,status,priority,created_by,owner_id,assignee_id,
                              origin_ticket_id,origin_session_id,due_at,workdirs,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        kind, projectId, p.milestone ?? parent?.milestone_id ?? null, p.parent ?? null, tpl?.id ?? null, terse(p.title, LINE, 'Ticket title'), p.brief ?? tpl?.brief ?? '',
        kind === 'issue' && !p.assignee ? 'backlog' : 'open', p.priority ?? 'normal', p.by, owner, p.assignee ? this.staff(p.assignee).id : null,
        p.origin_ticket ?? null, p.origin_session ?? null, p.due_at ?? null, JSON.stringify(p.workdirs ?? (parent ? JSON.parse(parent.workdirs) : [])), now(), now());
      for (const d of p.depends_on ?? []) this.db.run('INSERT OR IGNORE INTO ticket_deps VALUES (?,?)', id, this.ticket(d).id);
      const tags = [...(tpl ? JSON.parse(tpl.tags) as string[] : []), ...(p.tags ?? [])];
      if (tags.length) this.setTags('ticket', id, tags);
      for (const it of [...(tpl ? JSON.parse(tpl.items) as { kind: string; text: string }[] : []), ...(p.items ?? [])])
        this.db.run('INSERT INTO items (owner_type,owner_id,kind,text,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', 'ticket', id, it.kind, terse(it.text, LINE, 'Item'), p.by, now(), now());
      const t = this.ticket(id);
      // a sub-ticket shows up on its parent as a scope item whose state follows it
      if (parent && !this.db.get(`SELECT 1 FROM items WHERE owner_type='ticket' AND owner_id=? AND sub_ticket_id=?`, parent.id, id))
        this.db.run(`INSERT INTO items (owner_type,owner_id,kind,text,sub_ticket_id,created_by,created_at,updated_at) VALUES ('ticket',?,?,?,?,?,?,?)`, parent.id, 'scope', t.title, id, p.by, now(), now());
      const origin = p.origin_ticket ? this.ticket(p.origin_ticket) : undefined;
      const lead = projectId ? this.project(projectId).lead_id : null;
      this.emit({ type: `ticket.created`, entity: ['ticket', id], actor: p.by, tags, project_id: projectId,
        notify: [...this.watchers(t), ...(kind === 'issue' ? [origin?.owner_id, lead] : [])],
        summary: `${kind === 'issue' ? 'Issue' : kind === 'epic' ? 'Epic' : 'Ticket'} T-${id} "${t.title}" filed by @${this.staff(p.by).handle}`
          + (t.assignee_id ? `, assigned to ${this.handleOf(t.assignee_id)}` : '') + (origin ? ` (found while working T-${origin.id})` : '') + (parent ? ` (under T-${parent.id})` : '') });
      return id;
    });
  }

  updateTicket(id: number, by: number, patch: Partial<{
    status: string; title: string; brief: string; kind: string; priority: string; due_at: string; owner: string; assignee: string;
    now: string; result: string; workdirs: string[]; tags: string[]; add_depends_on: number[]; project: string; milestone: number;
  }>): string {
    return this.db.tx(() => {
      const before = this.ticket(id), changes: string[] = [];
      const set = (col: string, v: string | number | null) => this.db.run(`UPDATE tickets SET ${col}=?, updated_at=? WHERE id=?`, v, now(), id);
      let type = 'ticket.progress', loud = false, urgent = false;   // quiet progress reaches explicit subscribers only; loud changes also notify owner/assignee/creator
      if (patch.now !== undefined && patch.now !== before.now) { set('now', patch.now ? terse(patch.now, LINE, 'now') : ''); changes.push(`now: ${patch.now}`); }
      if (patch.title && patch.title !== before.title) { set('title', terse(patch.title, LINE, 'Ticket title')); changes.push('retitled'); }
      if (patch.brief !== undefined && patch.brief !== before.brief) { set('brief', patch.brief); changes.push('brief revised'); loud = true; type = 'ticket.updated'; }
      if (patch.kind && patch.kind !== before.kind) { set('kind', patch.kind); changes.push(`${before.kind} → ${patch.kind}`); loud = true; type = 'ticket.updated'; }
      if (patch.priority && patch.priority !== before.priority) { set('priority', patch.priority); changes.push(`priority → ${patch.priority}`); loud = true; type = 'ticket.updated'; }
      if (patch.due_at !== undefined && patch.due_at !== before.due_at) { set('due_at', patch.due_at || null); changes.push(`due ${patch.due_at || 'cleared'}`); loud = true; type = 'ticket.updated'; }
      if (patch.project) { const pr = this.project(patch.project); if (pr.id !== before.project_id) { set('project_id', pr.id); changes.push(`project → P:${pr.slug}`); } }
      if (patch.milestone !== undefined) { set('milestone_id', patch.milestone || null); changes.push(patch.milestone ? `milestone → M-${patch.milestone}` : 'milestone cleared'); }
      if (patch.workdirs) { set('workdirs', JSON.stringify(patch.workdirs)); changes.push('workdirs updated'); }
      if (patch.tags) { this.setTags('ticket', id, patch.tags); changes.push(`tags: ${patch.tags.join(', ')}`); }
      for (const d of patch.add_depends_on ?? []) { this.db.run('INSERT OR IGNORE INTO ticket_deps VALUES (?,?)', id, this.ticket(d).id); changes.push(`depends on T-${d}`); }
      if (patch.result !== undefined && patch.result !== before.result) { set('result', patch.result); changes.push(`result: ${excerpt(patch.result, 200)}`); loud = true; type = 'ticket.updated'; }
      if (patch.owner) { const o = this.staff(patch.owner); if (o.id !== before.owner_id) { set('owner_id', o.id); changes.push(`owner → @${o.handle}`); loud = true; type = 'ticket.assigned'; } }
      if (patch.assignee !== undefined) {
        const a = patch.assignee ? this.staff(patch.assignee) : null;
        if ((a?.id ?? null) !== before.assignee_id) { set('assignee_id', a?.id ?? null); changes.push(a ? `assigned to @${a.handle}` : 'unassigned'); loud = true; type = 'ticket.assigned'; }
      }
      if (patch.status && patch.status !== before.status) {
        if (patch.status === 'review' || patch.status === 'done') {
          // completion is proven against the checklist: nothing may still be open
          const open = this.itemsOf('ticket', id).filter(i => i.state === 'open');
          if (open.length) fail(`T-${id} cannot move to ${patch.status} with open items: ${open.map(i => `#${i.id} ${i.text}`).join('; ')}. Mark each done (with its outcome) or strike it (with the reason).`);
        }
        if (patch.status === 'done') {
          const actor = this.staff(by);
          if (by === before.assignee_id && by !== before.owner_id && !this.canManage(actor))
            fail(`Sign-off is not yours to give. Set status to "review" and put the result on the ticket; ${this.handleOf(before.owner_id) ?? 'the owner'} signs it off.`);
        }
        set('status', patch.status);
        this.db.run('UPDATE tickets SET closed_at=? WHERE id=?', closed(patch.status) ? now() : null, id);
        changes.push(`${before.status} → ${patch.status}`); loud = true; type = 'ticket.status'; urgent = patch.status === 'blocked';
        // items elsewhere that were farmed out to this ticket follow its state
        const outcome = this.ticket(id).result;
        if (patch.status === 'done') this.db.run(`UPDATE items SET state='done', outcome=COALESCE(?,outcome), updated_by=?, updated_at=? WHERE sub_ticket_id=? AND state='open'`, outcome ? excerpt(outcome, LINE) : null, by, now(), id);
        else if (patch.status === 'cancelled') this.db.run(`UPDATE items SET state='struck', outcome=COALESCE(?, 'sub-ticket cancelled'), updated_by=?, updated_at=? WHERE sub_ticket_id=? AND state='open'`, outcome ? excerpt(outcome, LINE) : null, by, now(), id);
        else this.db.run(`UPDATE items SET state='open', updated_by=?, updated_at=? WHERE sub_ticket_id=? AND state<>'open'`, by, now(), id);
      }
      if (!changes.length) return 'No changes';
      const body = changes.join('; ');
      if (changes.some(c => !c.startsWith('now:'))) this.logTicket(id, by, 'change', changes.filter(c => !c.startsWith('now:')).join('; '));
      const after = this.ticket(id), parent = after.parent_id ? this.ticket(after.parent_id) : undefined;
      this.emit({ type, entity: ['ticket', id], actor: by, urgent, tags: this.tagsOf('ticket', id), project_id: after.project_id,
        notify: loud ? [...this.watchers(before), ...this.watchers(after), ...(type === 'ticket.status' && parent ? [parent.owner_id, parent.assignee_id] : [])] : [],
        summary: `T-${id} "${after.title}" — @${this.staff(by).handle}: ${body}` });
      return body;
    });
  }

  /** Append one terse line to a ticket's log. */
  noteTicket(id: number, by: number, text: string) {
    const t = this.ticket(id);
    this.logTicket(id, by, 'note', terse(text, LOG_LINE, 'Log note'));
    this.emit({ type: 'ticket.progress', entity: ['ticket', id], actor: by, tags: this.tagsOf('ticket', id), project_id: t.project_id, summary: `T-${id} "${t.title}" — @${this.staff(by).handle} noted: ${text}` });
  }

  // ───────────────────────────── items (scope / risks / considerations / checklist) ─────────────────────────────

  private itemOwner(on: string): EntityRef {
    const ref = this.resolveRef(on);
    return ref[0] === 'ticket' || ref[0] === 'project' ? ref : fail('Items belong to a ticket (T-12) or a project (P:slug)');
  }

  addItem(p: { on: string; by: number; kind: string; text: string; sub_ticket?: number; reason?: string }): number {
    return this.db.tx(() => {
      const [type, ownerId] = this.itemOwner(p.on);
      if (p.sub_ticket) this.ticket(p.sub_ticket);
      const id = this.db.insert('INSERT INTO items (owner_type,owner_id,kind,text,sub_ticket_id,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
        type, ownerId, p.kind, terse(p.text, LINE, 'Item'), p.sub_ticket ?? null, p.by, now(), now());
      this.itemEvent([type, ownerId], p.by, `+ ${p.kind} #${id}: ${p.text}`, false, p.reason);
      return id;
    });
  }

  /** done = addressed; struck = the assessment was wrong or the path was abandoned (outcome says why); open = reopened. */
  setItem(itemId: number, by: number, patch: { state?: 'open' | 'done' | 'struck'; outcome?: string; text?: string; reason?: string }) {
    return this.db.tx(() => {
      const it = this.db.get<Item>('SELECT * FROM items WHERE id=?', itemId) ?? fail(`No such item: #${itemId}`);
      const outcome = patch.outcome ? terse(patch.outcome, LINE, 'Outcome') : it.outcome;
      if (patch.state === 'struck' && !patch.outcome) fail('Striking an item needs an outcome: one line saying why it turned out wrong or was abandoned, so nobody repeats it.');
      if (it.sub_ticket_id && patch.state && patch.state !== it.state) fail(`Item #${itemId} follows T-${it.sub_ticket_id}; change that ticket's status instead.`);
      if (patch.state === 'done' && it.kind === 'check' && !patch.outcome) fail('Checking off a checklist item needs an outcome: one line of proof (what you ran, saw or verified).');
      const text = patch.text ? terse(patch.text, LINE, 'Item') : it.text, state = patch.state ?? it.state;
      this.db.run('UPDATE items SET text=?, state=?, outcome=?, updated_by=?, updated_at=? WHERE id=?', text, state, outcome, by, now(), itemId);
      const mark = state === 'done' ? '✓' : state === 'struck' ? '✗' : '○';
      const newlyStruck = state === 'struck' && it.state !== 'struck';
      let added = '';
      // Work may already carry traces of a struck item. Once a ticket is under way, striking adds a
      // completion check so its removal from the deliverable is proven before sign-off.
      if (newlyStruck && it.owner_type === 'ticket' && it.kind !== 'check' && ['in_progress', 'blocked', 'review'].includes(this.ticket(it.owner_id).status)) {
        const checkId = this.db.insert(`INSERT INTO items (owner_type,owner_id,kind,text,created_by,created_at,updated_at) VALUES ('ticket',?,'check',?,?,?,?)`,
          it.owner_id, excerpt(`Nothing of struck #${itemId} remains in the deliverable: ${text}`, LINE - 1), by, now(), now());
        added = ` (added check #${checkId} to prove its removal)`;
      }
      this.itemEvent([it.owner_type, it.owner_id], by, `${mark} ${it.kind} #${itemId}: ${text}${outcome ? ` — ${outcome}` : ''}${added}`, newlyStruck, patch.reason ?? (newlyStruck ? outcome ?? undefined : undefined));
      return `${mark} #${itemId} ${state}${added}`;
    });
  }

  private itemEvent(owner: EntityRef, by: number, line: string, struck = false, reason?: string) {
    if (owner[0] === 'ticket') {
      const t = this.ticket(owner[1]);
      // Changing the items of a ticket someone else is working redirects their work: it must say why.
      if (t.assignee_id && by !== t.assignee_id) {
        if (!reason) fail(`T-${t.id} is being worked by ${this.handleOf(t.assignee_id)}. Give a short reason for this change so they understand it (and can push back if it does not hold up).`);
        const why = terse(reason ?? '', LINE, 'Reason');
        if (!line.includes(why)) line += ` (why: ${why})`;
      }
      this.logTicket(t.id, by, 'change', line);
      // The assignee ticking through their own items is quiet progress. A review edit by anyone else
      // changes the assignee's brief under them, so it is delivered to them (and the other watchers).
      const revised = by !== t.assignee_id;
      this.emit({ type: revised ? 'ticket.revised' : struck ? 'ticket.misdirection' : 'ticket.progress', entity: owner, actor: by, tags: this.tagsOf('ticket', t.id), project_id: t.project_id,
        notify: revised || struck ? this.watchers(t) : [],
        summary: `T-${t.id} "${t.title}" — @${this.staff(by).handle}${revised ? ' revised the ticket' : ''}: ${line}${revised && t.assignee_id ? ' — re-read it with ticket_get and adjust your work. If the change does not make sense to you, say so in a conversation with them before acting on it.' : ''}` });
    } else {
      const p = this.project(owner[1]);
      this.db.run('UPDATE projects SET updated_at=? WHERE id=?', now(), p.id);
      this.emit({ type: 'project.progress', entity: owner, actor: by, project_id: p.id, notify: struck || by !== p.lead_id ? [p.lead_id] : [], summary: `P:${p.slug} — @${this.staff(by).handle}: ${line}` });
    }
  }

  itemsOf(type: string, id: number): Item[] { return this.db.all<Item>('SELECT * FROM items WHERE owner_type=? AND owner_id=? ORDER BY id', type, id); }

  private renderItems(type: string, id: number): string[] {
    const items = this.itemsOf(type, id), out: string[] = [];
    for (const kind of ITEM_KINDS) {
      const group = items.filter(i => i.kind === kind);
      if (!group.length) continue;
      out.push(`${ITEM_HEADINGS[kind]} (${group.filter(i => i.state === 'done').length}/${group.filter(i => i.state !== 'struck').length})`);
      for (const i of group) {
        const sub = i.sub_ticket_id ? this.ticket(i.sub_ticket_id) : undefined;
        const farmed = sub ? ` → T-${sub.id} (${sub.status}${sub.assignee_id ? `, ${this.handleOf(sub.assignee_id)}` : ''})` : '';
        const tail = i.outcome ? ` — ${i.outcome}` : '';
        out.push(i.state === 'struck' ? `  [~] #${i.id} ~~${i.text}~~${farmed}${tail}` : `  [${i.state === 'done' ? 'x' : ' '}] #${i.id} ${i.text}${farmed}${tail}`);
      }
    }
    return out;
  }

  /** One-line ticket summary. */
  ticketLine(t: Ticket): string {
    const bits = [t.status, t.priority !== 'normal' ? t.priority : '', this.handleOf(t.assignee_id) ?? 'unassigned', t.due_at ? `due ${day(t.due_at)}` : ''].filter(Boolean);
    return `T-${t.id} [${t.kind}] ${t.title} — ${bits.join(' · ')}${t.now ? ` — now: ${t.now}` : ''}`;
  }

  /** The at-a-glance view of a ticket: header, where it's at, structured items, links, recent log. */
  renderTicket(id: number, opts: { log?: number; brief?: boolean } = {}): string {
    const t = this.ticket(id), out: string[] = [];
    const tags = this.tagsOf('ticket', id);
    out.push(`T-${t.id} [${t.kind}] ${t.title}`);
    out.push([`${t.status} · ${t.priority}`, `assignee ${this.handleOf(t.assignee_id) ?? 'none'}`, `owner ${this.handleOf(t.owner_id) ?? 'none'}`,
      t.project_id ? `P:${this.project(t.project_id).slug}${t.milestone_id ? ` M-${t.milestone_id}` : ''}` : '', t.parent_id ? `under T-${t.parent_id}` : '',
      t.due_at ? `due ${day(t.due_at)}` : '', tags.length ? `#${tags.join(' #')}` : ''].filter(Boolean).join(' · '));
    out.push(`Now: ${t.now || '(not set)'}`);
    if (t.origin_ticket_id) out.push(`Found while working T-${t.origin_ticket_id}`);
    if (opts.brief !== false && t.brief) out.push('Brief:', ...t.brief.split('\n').map(l => '  ' + l));
    out.push(...this.renderItems('ticket', id));
    const deps = this.db.all<{ id: number; status: string }>('SELECT t.id, t.status FROM ticket_deps d JOIN tickets t ON t.id=d.depends_on WHERE d.ticket_id=?', id);
    if (deps.length) out.push('Depends on: ' + deps.map(d => `T-${d.id} (${d.status})`).join(', '));
    const workdirs = JSON.parse(t.workdirs) as string[];
    if (workdirs.length) out.push('Workdirs: ' + workdirs.join(', '));
    const links = this.linksOf('ticket', id);
    if (links.length) out.push('Linked: ' + links.join('; '));
    if (t.result) out.push(`Result: ${t.result}`);
    const n = opts.log ?? 8, total = this.db.get<{ n: number }>('SELECT COUNT(*) n FROM ticket_log WHERE ticket_id=?', id)!.n;
    if (n && total) {
      out.push(`Log (${Math.min(n, total)} of ${total})`);
      for (const l of this.db.all<any>(`SELECT s.handle, l.created_at, l.body FROM ticket_log l JOIN staff s ON s.id=l.author_id WHERE ticket_id=? ORDER BY l.id DESC LIMIT ?`, id, n).reverse())
        out.push(`  ${l.created_at.slice(5, 16).replace('T', ' ')} @${l.handle}: ${l.body}`);
    }
    return out.join('\n');
  }

  listTickets(opts: { status?: string; kind?: string; assignee?: string; owner?: string; project?: string; tags?: string[]; open_only?: boolean; unassigned?: boolean; query?: string; limit?: number }): string[] {
    const where = ['1=1'], params: (string | number)[] = [];
    if (opts.status) { where.push('status=?'); params.push(opts.status); }
    if (opts.kind) { where.push('kind=?'); params.push(opts.kind); }
    if (opts.open_only) where.push(`status NOT IN ('done','cancelled')`);
    if (opts.unassigned) where.push('assignee_id IS NULL');
    if (opts.assignee) { where.push('assignee_id=?'); params.push(this.staff(opts.assignee).id); }
    if (opts.owner) { where.push('owner_id=?'); params.push(this.staff(opts.owner).id); }
    if (opts.project) { where.push('project_id=?'); params.push(this.project(opts.project).id); }
    if (opts.query) { where.push('(title LIKE ? OR brief LIKE ?)'); params.push(`%${opts.query}%`, `%${opts.query}%`); }
    if (opts.tags?.length) where.push(`id IN ${this.taggedIds('ticket', opts.tags)}`);
    return this.db.all<Ticket>(
      `SELECT * FROM tickets WHERE ${where.join(' AND ')}
       ORDER BY due_at IS NULL, due_at, CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, id LIMIT ?`,
      ...params, opts.limit ?? 50).map(t => this.ticketLine(t));
  }

  // ───────────────────────────── sessions & workers ─────────────────────────────

  session(id: number): Session { return this.db.get<Session>('SELECT * FROM sessions WHERE id=?', id) ?? fail(`No such session: S-${id}`); }

  activeSession(staffId: number): Session | undefined {
    return this.db.get<Session>(`SELECT * FROM sessions WHERE staff_id=? AND status IN ('queued','running','idle') ORDER BY id DESC LIMIT 1`, staffId);
  }

  /** Queue a prompt for an agent: continues their live session if there is one, else starts a new one. */
  queuePrompt(staffId: number, prompt: string, opts: { ticket_id?: number; position?: string } = {}): number {
    const s = this.staff(staffId);
    if (s.kind !== 'agent') fail(`@${s.handle} is a human; message them in a conversation instead.`);
    const live = this.activeSession(staffId);
    if (live) {
      // a running session keeps running: the prompt waits on it and is delivered as its next turn
      this.db.run(`UPDATE sessions SET status=CASE WHEN status='running' THEN 'running' ELSE 'queued' END, prompt=?, updated_at=? WHERE id=?`, live.prompt ? `${live.prompt}\n\n${prompt}` : prompt, now(), live.id);
      return live.id;
    }
    const pos = opts.position ? this.position(opts.position) : this.seatsOf(staffId)[0];
    return this.db.insert(`INSERT INTO sessions (staff_id,position_id,status,prompt,ticket_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`,
      staffId, pos?.id ?? null, 'queued', prompt, opts.ticket_id ?? null, now(), now());
  }

  /** Create a temporary worker in a worker-pool position, hand it a ticket and/or brief, and queue its session. */
  spawnWorker(p: { by: number; position: string; ticket_id?: number; brief?: string; model?: string; account?: string }) {
    return this.db.tx(() => {
      const boss = this.staff(p.by), pos = this.position(p.position);
      if (!this.canManage(boss)) fail('Your position is not allowed to spawn workers. Ask your manager.');
      if (pos.kind !== 'worker') fail(`${pos.slug} is a standing position, not a worker pool. Worker pools: ${this.positions().filter(x => x.kind === 'worker').map(x => x.slug).join(', ') || '(none defined)'}`);
      let n = this.db.get<{ n: number }>('SELECT COUNT(*) n FROM seats WHERE position_id=?', pos.id)!.n + 1;
      while (this.db.get('SELECT 1 FROM staff WHERE handle=?', `${pos.slug}-${n}`)) n++;
      const worker = this.hire({ handle: `${pos.slug}-${n}`, name: `${pos.title} #${n}`, kind: 'agent', position: pos.slug, manager: boss.handle, by: p.by });
      if (p.model || p.account) this.setStaff(worker.handle, { model: p.model, account: p.account });
      let prompt = p.brief ?? '';
      if (p.ticket_id) {
        this.updateTicket(p.ticket_id, p.by, { assignee: worker.handle });
        prompt = `You have been assigned ticket T-${p.ticket_id}. Read it with ticket_get, then work it to completion.\n\n${prompt}`.trim();
      }
      if (!prompt) fail('Give the worker a ticket_id, a brief, or both');
      const sessionId = this.queuePrompt(worker.id, prompt, { ticket_id: p.ticket_id });
      return { worker: '@' + worker.handle, session: `S-${sessionId}`, ticket: p.ticket_id ? `T-${p.ticket_id}` : null };
    });
  }

  listSessions(opts: { active_only?: boolean; limit?: number } = {}) {
    return this.db.all<any>(
      `SELECT x.id, '@'||s.handle AS staff, x.status, x.ticket_id, x.turns, round(x.cost_usd,3) AS cost_usd, x.updated_at, x.summary, x.error
       FROM sessions x JOIN staff s ON s.id=x.staff_id ${opts.active_only ? `WHERE x.status IN ('queued','running','idle')` : ''}
       ORDER BY x.id DESC LIMIT ?`, opts.limit ?? 30).map(r => ({ ...r, id: `S-${r.id}`, ticket_id: r.ticket_id ? `T-${r.ticket_id}` : null }));
  }

  // ───────────────────────────── escalation ─────────────────────────────

  escalate(p: { by: number; subject: string; body: string; to?: string; urgent?: boolean; ticket_id?: number; invite?: string[]; block_ticket?: boolean }) {
    return this.db.tx(() => {
      const me = this.staff(p.by);
      let targets: Staff[];
      if (!p.to || p.to === 'manager') { targets = this.managersOf(me); if (!targets.length) targets = [this.nearestHuman(me)].filter(Boolean) as Staff[]; }
      else if (p.to === 'human') targets = [this.nearestHuman(me)].filter(Boolean) as Staff[];
      else targets = [this.staff(p.to)];
      targets = targets.filter(t => t.id !== me.id);
      if (!targets.length) fail('Nobody to escalate to: no manager or human found. Use staff_list and name someone with `to`.');
      const names = targets.map(t => '@' + t.handle).join(', ');
      const convId = this.openConversation({
        by: p.by, kind: 'escalation', title: `Escalation: ${excerpt(p.subject, 120)}`, members: [...targets.map(t => t.handle), ...(p.invite ?? [])],
        tags: ['escalation'], urgent: p.urgent ?? true, about: p.ticket_id ? [`T-${p.ticket_id}`] : [], message: p.body,
      });
      this.emit({ type: 'escalation.raised', entity: ['conversation', convId], actor: p.by, urgent: true, tags: ['escalation'],
        summary: `@${me.handle} escalated to ${names}: ${p.subject} (C-${convId})` });
      if (p.ticket_id) {
        this.noteTicket(p.ticket_id, p.by, `Escalated to ${names} in C-${convId}: ${excerpt(p.subject, 120)}`);
        if (p.block_ticket) this.updateTicket(p.ticket_id, p.by, { status: 'blocked' });
      }
      return { conversation: `C-${convId}`, escalated_to: names };
    });
  }

  // ───────────────────────────── vault ─────────────────────────────

  vaultStore(p: { by: number; session_id?: number; src: string; title: string; description?: string; tags?: string[]; ticket_id?: number }) {
    if (!existsSync(p.src)) fail(`Nothing at ${p.src}`);
    const id = this.db.insert('INSERT INTO vault (title,description,rel_path,staff_id,session_id,ticket_id,created_at) VALUES (?,?,?,?,?,?,?)',
      p.title, p.description ?? '', '', p.by, p.session_id ?? null, p.ticket_id ?? null, now());
    const rel = join(String(id), basename(p.src)), dest = join(DATA_DIR, 'vault', rel);
    mkdirSync(join(DATA_DIR, 'vault', String(id)), { recursive: true });
    cpSync(p.src, dest, { recursive: true });
    const size = (f: string): number => statSync(f).isDirectory() ? readdirSync(f).reduce((n, c) => n + size(join(f, c)), 0) : statSync(f).size;
    this.db.run('UPDATE vault SET rel_path=?, bytes=? WHERE id=?', rel, size(dest), id);
    if (p.tags?.length) this.setTags('vault', id, p.tags);
    if (p.ticket_id) this.addLink(`T-${p.ticket_id}`, `V-${id}`, p.by);
    this.emit({ type: 'vault.stored', entity: ['vault', id], actor: p.by, tags: p.tags, summary: `@${this.staff(p.by).handle} stored V-${id} "${p.title}" in the vault${p.ticket_id ? ` for T-${p.ticket_id}` : ''}` });
    return { id: `V-${id}`, path: dest };
  }

  vaultSearch(opts: { query?: string; tags?: string[]; ticket_id?: number; limit?: number }) {
    const where = ['1=1'], params: (string | number)[] = [];
    if (opts.query) { where.push('(title LIKE ? OR description LIKE ?)'); params.push(`%${opts.query}%`, `%${opts.query}%`); }
    if (opts.ticket_id) { where.push('ticket_id=?'); params.push(opts.ticket_id); }
    if (opts.tags?.length) where.push(`id IN ${this.taggedIds('vault', opts.tags)}`);
    return this.db.all<any>(`SELECT * FROM vault WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, ...params, opts.limit ?? 20).map(v => ({
      id: `V-${v.id}`, title: v.title, description: v.description, file: basename(v.rel_path), bytes: v.bytes, tags: this.tagsOf('vault', v.id),
      by: this.handleOf(v.staff_id), ticket: v.ticket_id ? `T-${v.ticket_id}` : null, stored: day(v.created_at),
    }));
  }

  vaultPath(id: number): string {
    const v = this.db.get<{ rel_path: string }>('SELECT rel_path FROM vault WHERE id=?', id) ?? fail(`No such vault item: V-${id}`);
    return join(DATA_DIR, 'vault', v.rel_path);
  }
}

/** Accepts 12, "12", "T-12", "C-12", "S-12", "V-12". */
export function parseId(ref: string | number): number {
  const n = typeof ref === 'number' ? ref : Number(String(ref).trim().replace(/^[A-Za-z]-?/, '').replace(/^#/, ''));
  return Number.isInteger(n) && n > 0 ? n : fail(`Bad reference: ${ref}`);
}
