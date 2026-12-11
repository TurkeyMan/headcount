// Session host: runs agent sessions on the Claude Agent SDK, gives each one the harness tools bound to
// its identity, confines it to a home directory, and wakes it when notices arrive.
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createSdkMcpServer, query, tool as sdkTool } from '@anthropic-ai/claude-agent-sdk';
import type { CanUseTool, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { DATA_DIR, now } from './db.ts';
import { Harness, HarnessError } from './harness.ts';
import type { Position, Session, Staff } from './harness.ts';
import { TOOLS, callTool } from './tools.ts';
import type { Ctx } from './tools.ts';

const inside = (root: string, p: string) => { const r = relative(resolve(root), resolve(p)); return !r.startsWith('..') && !isAbsolute(r); };
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const HOUSE_RULES = `
## How this organisation works

You work inside a coordination harness shared with other agents and with humans. Its tools are named mcp__harness__*.

**Do not rediscover what the organisation already knows.** Exploring a codebase or a problem from scratch is the most expensive thing you can do, and it fills your context with material you mostly will not need. Work in this order:
1. \`search\` the knowledge base and past conversations.
2. \`who_knows\` the topic, and ask that person a short, specific question in a conversation. Someone who already holds the context can answer in a line what would take you an hour to reconstruct. Anyone may ask anyone, across teams and projects; a factual question does not need to go through managers.
3. Only then investigate yourself, and only as deep as the task needs.

The same applies in the other direction. When a colleague asks you something, answer briefly from what you already know, and say plainly if you do not know rather than investigating on their behalf. When your work touches an area someone else is the authority on (another repo, another team's subsystem), ask them how it should be done rather than deciding it for them; coordinate changes that cross that line in a conversation with the people who own both sides. And whatever you did have to work out the hard way, write into the knowledge base before you finish, so it is the last time anyone pays for it.

**This session is your private working context.** Nobody else reads it, and the text you write at the end of a turn goes nowhere. Anything another person needs has to be put into the harness: post it in a conversation, record it on the ticket, or write it into the knowledge base. Humans are staff like everyone else and are reached the same way.

**Knowledge lives in the knowledge base, not in you.** You have no private memory between sessions. Before starting work or asking a colleague, \`search\` (it covers articles and past conversations). When you learn something durable (a decision, a convention, how something works, project state), write or update a short article with \`kb_write\` and tag it. Use \`context_set\` only for your own small working notes and pointers.

**Tickets show where the work is at.** Keep \`now\` to one current line. Record what is in scope, the key risks and the considerations as items, and tick them off as they are addressed. When an assessment turns out wrong or a path is abandoned, strike the item with the reason instead of deleting it, so nobody repeats it. Keep log notes to one line. If someone else revises your ticket, re-read it and adjust, including undoing work that no longer belongs. Revisions come with a reason; when you revise a ticket someone else is working, give yours. Anything you notice that is outside your charter goes to \`issue_file\`; do not widen your own scope.

**Finishing.** Every item must be done or struck before a ticket can leave your hands. Put the outcome in \`result\`, set status "review", and the owner signs it off.

**Talk through recorded conversations.** Use \`conv_open\` / \`conv_post\`. Pick up an earlier conversation when you are extending it; open a new one for a new subject. Reply when you have something to add; a bare acknowledgement only wakes the other person for nothing.

**Push back when a directive does not hold up.** You are expected to use judgment, whoever the instruction comes from, human or agent. If a brief, a ticket revision or a request conflicts with common sense, with how the system is actually built, or with what you have found, do not quietly comply and do not quietly ignore it: open a conversation with the person, link the ticket, state the concern and what you propose instead, and bring in others if it needs wider agreement. Once it is settled, follow the decision and record it.

**Escalate early.** If something goes sideways, is ambiguous in a way that matters, or exceeds your authority, \`escalate\` to your manager or a human and say what you need decided.

**Notices** from the harness arrive as the opening message of a turn. When you have nothing left to do and are waiting on someone, simply end your turn: you will be woken when something happens.

**Workspace.** Your current directory is your home for this session. Write only there and in the work directories your ticket grants. The home directory is deleted when the session ends: use \`vault_store\` for anything worth keeping.`;

/** The standing prompt for a session: who you are, your role, your side-context, and the house rules. */
export function buildSystemPrompt(h: Harness, session: Session): string {
  const me = h.staff(session.staff_id);
  const seats = h.seatsOf(me.id);
  const acting: Position | undefined = session.position_id ? h.position(session.position_id) : seats[0];
  const out: string[] = [`# You are ${me.name} (@${me.handle})`];
  if (acting) {
    out.push(`You hold the position **${acting.title}**${acting.kind === 'worker' ? ' as a temporary worker: you exist for the task you were given and leave when it is done' : ''}.`);
    if (acting.description) out.push(acting.description);
    if (acting.role_prompt) out.push(`## Your role\n${acting.role_prompt}`);
  }
  if (me.persona) out.push(`## You, specifically\n${me.persona}`);
  const managers = h.managersOf(me).map(m => `@${m.handle}${m.kind === 'human' ? ' (human)' : ''}`);
  const reports = h.reportsOf(me).map(m => '@' + m.handle);
  out.push(`## Where you sit\nYou report to: ${managers.join(', ') || 'nobody'}.${reports.length ? ` Reporting to you: ${reports.join(', ')}.` : ''}`
    + (seats.length > 1 ? ` You also hold: ${seats.filter(p => p.id !== acting?.id).map(p => p.title).join(', ')}.` : '')
    + ` Use \`org_chart\` and \`staff_list\` to see everyone else.`);
  out.push(HOUSE_RULES);
  if (acting?.kind === 'worker') out.push(`**When your task is complete** (ticket in "review" with its result recorded), call \`session_end\` with a short summary. That closes this session and you are done.`);
  for (const p of seats) {
    const notes = h.ctxList('position', p.id);
    if (notes.length) out.push(`## Side-context of the ${p.title} position (shared with its occupants; scope "${p.slug}")\n${notes.map(n => `- ${n.key}: ${n.value}`).join('\n')}`);
  }
  const mine = h.ctxList('staff', me.id);
  if (mine.length) out.push(`## Your personal side-context (scope "me")\n${mine.map(n => `- ${n.key}: ${n.value}`).join('\n')}`);
  if (session.ticket_id) out.push(`## Your ticket\nThis session exists to work T-${session.ticket_id}.`);
  return out.join('\n\n');
}

export type HostOptions = { maxConcurrent?: number; pollMs?: number; debounceMs?: number; maxTurnsPerSession?: number; log?: (line: string) => void };

export class Host {
  h: Harness;
  private running = new Map<number, AbortController>();
  private timer?: ReturnType<typeof setInterval>;
  private opts: Required<HostOptions>;

  constructor(h: Harness, opts: HostOptions = {}) {
    this.h = h;
    this.opts = { maxConcurrent: 4, pollMs: 1500, debounceMs: 2000, maxTurnsPerSession: 80, log: line => console.log(line), ...opts };
  }

  get busy() { return this.running.size; }

  start() {
    // sessions that were mid-turn when a previous host died are resumed
    for (const s of this.h.db.all<Session>(`SELECT * FROM sessions WHERE status='running'`))
      this.h.db.run(`UPDATE sessions SET status='queued', prompt=?, updated_at=? WHERE id=?`,
        'The host restarted while you were mid-turn. Check where your ticket and conversations stand, then carry on.', now(), s.id);
    this.timer = setInterval(() => { try { this.tick(); } catch (e) { this.opts.log(`[host] tick failed: ${e}`); } }, this.opts.pollMs);
    this.tick();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    for (const ac of this.running.values()) ac.abort();
  }

  /** One scheduling pass: launch queued sessions, and turn pending notices into wake-ups. */
  tick() {
    const cutoff = new Date(Date.now() - this.opts.debounceMs).toISOString();
    const pending = this.h.db.all<{ staff_id: number; newest: string; urgent: number }>(
      `SELECT n.staff_id, MAX(n.created_at) AS newest, MAX(n.urgent) AS urgent FROM notices n JOIN staff s ON s.id=n.staff_id
       WHERE n.delivered_at IS NULL AND s.kind='agent' AND s.status='active' GROUP BY n.staff_id`);
    for (const p of pending) {
      if (p.newest > cutoff) continue;                           // let a burst settle so it arrives as one batch
      const live = this.h.activeSession(p.staff_id);
      if (live && live.status !== 'idle') continue;              // mid-turn or already queued: deliver after
      const standing = this.h.seatsOf(p.staff_id).some(x => x.kind === 'standing');
      const notices = this.h.takeNotices(p.staff_id);
      if (!live && !standing) continue;                          // a worker with no session has nobody to wake
      const lines = notices.map((n, i) => `${i + 1}. ${n.urgent ? '(URGENT) ' : ''}${n.body}`);
      this.h.queuePrompt(p.staff_id,
        `[Harness notices: ${notices.length} new]\n${lines.join('\n')}\n\nThese are automated notices from the harness, not a person speaking in this session. `
        + `Act on what needs acting on through the harness tools, then end your turn.`);
    }
    for (const s of this.h.db.all<Session>(`SELECT * FROM sessions WHERE status='queued' ORDER BY updated_at`)) {
      if (this.running.size >= this.opts.maxConcurrent) break;
      if (!this.running.has(s.id)) void this.runTurn(s.id);
    }
  }

  private transcript(sessionId: number, line: string) {
    mkdirSync(join(DATA_DIR, 'logs'), { recursive: true });
    appendFileSync(join(DATA_DIR, 'logs', `S-${sessionId}.log`), `[${now()}] ${line}\n`);
  }

  /** Directories this session may write to: its home, plus whatever its ticket currently grants. */
  private writable(session: Session): string[] {
    const dirs = [session.home_dir!];
    if (session.ticket_id) dirs.push(...(JSON.parse(this.h.ticket(session.ticket_id).workdirs) as string[]));
    return dirs;
  }

  private policy(sessionId: number): CanUseTool {
    return async (toolName, input, o) => {
      if (toolName.startsWith('mcp__harness__')) return { behavior: 'allow' };
      const allowed = this.writable(this.h.session(sessionId));
      const ok = (p: string) => allowed.some(d => inside(d, p));
      const deny = (p: string) => ({ behavior: 'deny' as const,
        message: `${p} is outside your workspace. You may write in your home directory and the work directories your ticket grants (${allowed.join(', ')}). If the task needs another location, ask the ticket owner to grant it, or escalate.` });
      if (FILE_WRITE_TOOLS.has(toolName)) {
        const target = String(input.file_path ?? input.notebook_path ?? '');
        return target && ok(resolve(allowed[0], target)) ? { behavior: 'allow' } : deny(target || '(no path)');
      }
      if (toolName === 'Bash' && o.blockedPath && !ok(o.blockedPath)) return deny(o.blockedPath);
      return { behavior: 'allow' };
    };
  }

  /** Run one turn of a session: deliver its pending prompt and let the agent work until it stops. */
  async runTurn(sessionId: number): Promise<void> {
    const h = this.h, ac = new AbortController();
    this.running.set(sessionId, ac);
    let s = h.session(sessionId);
    const me: Staff = h.staff(s.staff_id), tag = `[S-${sessionId} @${me.handle}]`;
    let prompt = s.prompt ?? 'Continue.';
    // A new ticket session starts with what the organisation already knows about the subject, so the first move is to read and ask, not to explore.
    if (!s.sdk_session_id && s.ticket_id) {
      const t = h.ticket(s.ticket_id), known = h.whoKnows(`${t.title} ${h.tagsOf('ticket', t.id).join(' ')}`, me.id, 3);
      const lines = [
        known.already_written.length ? `Articles: ${known.already_written.join('; ')}` : '',
        known.past_work.length ? `Finished work on similar ground: ${known.past_work.join('; ')}` : '',
        known.people.length ? `People with context: ${known.people.map(p => `${p.who} (${p.because.slice(0, 2).join(', ')})`).join('; ')}` : '',
      ].filter(Boolean);
      if (lines.length) prompt += `\n\n[Starting points the harness found for this ticket. Read and ask before exploring from scratch.]\n${lines.join('\n')}`;
    }
    const home = s.home_dir ?? join(DATA_DIR, 'homes', `S-${sessionId}-${me.handle}`);
    mkdirSync(home, { recursive: true });
    h.db.run(`UPDATE sessions SET status='running', prompt=NULL, home_dir=?, updated_at=? WHERE id=?`, home, now(), sessionId);
    s = h.session(sessionId);
    if (!s.sdk_session_id) h.emit({ type: 'session.started', entity: ['session', sessionId], actor: me.id, summary: `S-${sessionId} started for @${me.handle}${s.ticket_id ? ` on T-${s.ticket_id}` : ''}` });
    this.opts.log(`${tag} turn ${s.turns + 1} ← ${prompt.split('\n')[0].slice(0, 140)}`);
    this.transcript(sessionId, `PROMPT ${prompt}`);

    const ctx: Ctx = { h, staffId: me.id, sessionId, home };
    const server = createSdkMcpServer({
      name: 'harness',
      tools: TOOLS.map(t => sdkTool(t.name, t.description, t.shape, async args => {
        try {
          const text = callTool(ctx, t.name, args);
          this.transcript(sessionId, `TOOL ${t.name} ${JSON.stringify(args)}`);
          return { content: [{ type: 'text' as const, text }] };
        } catch (e) {
          if (!(e instanceof HarnessError)) this.opts.log(`${tag} tool ${t.name} crashed: ${(e as Error).stack}`);
          this.transcript(sessionId, `TOOL ${t.name} ${JSON.stringify(args)} → ERROR ${(e as Error).message}`);
          return { content: [{ type: 'text' as const, text: (e as Error).message }], isError: true };
        }
      })),
    });

    // Streaming input keeps the control channel open for the permission callback; the turn ends when the result arrives.
    let finished!: () => void;
    const done = new Promise<void>(r => { finished = r; });
    async function* input(): AsyncGenerator<SDKUserMessage> {
      yield { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null } as SDKUserMessage;
      await done;
    }
    // Model and login are fixed when a session first runs: its transcript lives with that login, so a resume must use the same one.
    if (!s.sdk_session_id) {
      const rt = h.runtimeFor(me, s.position_id ? h.position(s.position_id) : undefined);
      h.db.run('UPDATE sessions SET model=?, login_id=? WHERE id=?', rt.model, rt.login?.id ?? null, sessionId);
      s = h.session(sessionId);
    }
    const login = s.login_id ? h.login(s.login_id) : undefined;
    let error: string | undefined, cost = 0;
    const env: Record<string, string | undefined> = { ...process.env };
    if (login?.kind === 'config_dir') env.CLAUDE_CONFIG_DIR = login.value;
    else if (login?.kind === 'api_key_env') {
      if (process.env[login.value]) env.ANTHROPIC_API_KEY = process.env[login.value];
      else error = `login "${login.name}" expects the environment variable ${login.value}, which is not set where the host runs`;
    }
    try {
      if (error) throw new Error(error);
      const run = query({
        prompt: input(),
        options: {
          cwd: home,
          additionalDirectories: this.writable(s).slice(1),
          systemPrompt: { type: 'preset', preset: 'claude_code', append: buildSystemPrompt(h, s) },
          mcpServers: { harness: server },
          canUseTool: this.policy(sessionId),
          permissionMode: 'default',
          settingSources: [],                    // isolated: no user/project settings, memory files or extra MCP servers leak in
          model: s.model ?? process.env.HARNESS_MODEL ?? undefined,
          env,
          resume: s.sdk_session_id ?? undefined,
          abortController: ac,
        },
      });
      for await (const m of run) {
        if (m.type === 'system' && m.subtype === 'init') h.db.run('UPDATE sessions SET sdk_session_id=? WHERE id=?', m.session_id, sessionId);
        else if (m.type === 'assistant') {
          for (const block of m.message.content as { type: string; text?: string; name?: string; input?: unknown }[]) {
            if (block.type === 'text' && block.text?.trim()) this.transcript(sessionId, `THINKS ${block.text.trim()}`);
            else if (block.type === 'tool_use' && !block.name?.startsWith('mcp__harness__')) this.transcript(sessionId, `USES ${block.name} ${JSON.stringify(block.input).slice(0, 400)}`);
          }
        } else if (m.type === 'result') {
          cost = m.total_cost_usd ?? 0;
          if (m.subtype !== 'success' || m.is_error) error = m.subtype === 'success' ? String(m.result).slice(0, 500) : `${m.subtype}${'errors' in m && m.errors?.length ? `: ${m.errors.join('; ')}` : ''}`;
          finished();
        }
      }
    } catch (e) {
      error = ac.signal.aborted ? 'aborted by host' : (e as Error).message;
    } finally {
      finished();
      this.running.delete(sessionId);
    }

    s = h.session(sessionId);
    h.db.run('UPDATE sessions SET turns=turns+1, cost_usd=cost_usd+?, updated_at=? WHERE id=?', cost, now(), sessionId);
    const managers = h.managersOf(me).map(m => m.id);
    if (error && error !== 'aborted by host') {
      h.db.run(`UPDATE sessions SET status='failed', error=?, ended_at=? WHERE id=?`, error, now(), sessionId);
      h.emit({ type: 'session.failed', entity: ['session', sessionId], actor: me.id, urgent: true, notify: managers,
        summary: `S-${sessionId} (@${me.handle}${s.ticket_id ? `, T-${s.ticket_id}` : ''}) failed: ${error}` });
      if (s.ticket_id) h.noteTicket(s.ticket_id, me.id, `Session S-${sessionId} failed: ${error}`.slice(0, 240));
      this.opts.log(`${tag} FAILED: ${error}`);
    } else if (s.end_requested) {
      this.finish(s, me, managers);
      this.opts.log(`${tag} ended: ${s.summary ?? ''}`);
    } else if (s.turns + 1 >= this.opts.maxTurnsPerSession) {
      h.db.run(`UPDATE sessions SET status='failed', error='turn limit reached', ended_at=? WHERE id=?`, now(), sessionId);
      h.emit({ type: 'session.failed', entity: ['session', sessionId], actor: me.id, urgent: true, notify: managers,
        summary: `S-${sessionId} (@${me.handle}) was stopped after ${s.turns + 1} turns; it may be stuck in a loop.` });
    } else {
      // idle: waiting on events. If a prompt was queued while we ran, leave it queued.
      h.db.run(`UPDATE sessions SET status=CASE WHEN prompt IS NULL THEN 'idle' ELSE 'queued' END WHERE id=?`, sessionId);
      this.opts.log(`${tag} idle ($${cost.toFixed(3)})`);
    }
  }

  /** Close a session for good: clean the home directory and retire temporary workers. */
  private finish(s: Session, me: Staff, managers: number[]) {
    const h = this.h;
    h.db.run(`UPDATE sessions SET status='done', ended_at=? WHERE id=?`, now(), s.id);
    if (s.home_dir && !s.keep_home) rmSync(s.home_dir, { recursive: true, force: true, maxRetries: 3 });
    h.emit({ type: 'session.ended', entity: ['session', s.id], actor: me.id, notify: managers,
      summary: `@${me.handle} finished S-${s.id}${s.ticket_id ? ` (T-${s.ticket_id})` : ''}: ${s.summary ?? '(no summary)'}` });
    const seats = h.seatsOf(me.id);
    if (me.manager_id && seats.length && seats.every(p => p.kind === 'worker')) h.retire(me.id);
  }
}
