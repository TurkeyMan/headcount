// Gemini agent turns through the Antigravity CLI's ACP server (`agy acp`), spoken to with the official ACP client library.
// The agent runtime is agy's own: it holds the Google sign-in, runs the model loop and calls the harness tools over MCP.
// This module is one turn's protocol work; the host supplies the process, prompt and persistence (Host.runGemini).
//
// ACP supplies no OS sandbox. The client advertises no file or terminal capabilities. Its permission policy covers requests
// agy sends to ACP, including the session's Headcount bridge and the native tools approved for this turn.
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk';
import type { Stream } from '@agentclientprotocol/sdk';
import { agyCommand } from './accounts.ts';

/** A running agy ACP server, or an in-process stand-in (tests): the target the client connects to. */
export type AcpProcess = { target: Stream | Parameters<ReturnType<typeof client>['connectWith']>[0]; kill(): void; exited: Promise<void>; stderr(): string };

/** Start `agy acp` with this environment and working directory. */
export function spawnAgyAcp(env: NodeJS.ProcessEnv, cwd: string): AcpProcess {
  const bin = agyCommand();
  const child = spawn(bin.cmd, [...bin.pre, 'acp', '--disable-telemetry'], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let err = '';
  child.stderr.on('data', d => { err = (err + d).slice(-4000); });
  const exited = new Promise<void>(resolve => { child.on('exit', () => resolve()); child.on('error', e => { err += `\n${e.message}`; resolve(); }); });
  return { target: ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>),
    kill: () => { try { child.kill(); } catch { /* gone */ } }, exited, stderr: () => err };
}

const AGY_SHELL_FILE_TOOLS = ['run_command', 'read_file', 'write_file', 'edit_file'] as const;

/** The role must opt in explicitly. The Codex server default does not grant Gemini native tool approvals. */
export function geminiNativeTools(role?: { codex_sandbox?: string | null; network?: number | null }): readonly string[] {
  if (role?.codex_sandbox !== 'full') return [];
  return role.network === 0 ? AGY_SHELL_FILE_TOOLS : [...AGY_SHELL_FILE_TOOLS, 'search_web'];
}

export function geminiRuntimeLimits(nativeTools: readonly string[]): string {
  const limits = 'Antigravity may auto-approve workspace reads and web searches without asking Headcount.';
  if (!nativeTools.length) return `Gemini (agy) Confined denies native tool permission requests. ${limits}`;
  return `Gemini (agy) Full access approves native shell and file requests. Commands start in the session home and inherit the host account’s filesystem and network access. ${limits}`;
}

export type AcpUsage = { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number; cachedWriteTokens?: number; thoughtTokens?: number; totalTokens?: number };
/** The harness MCP bridge for one session: an unguessable per-session name, and the exact tool names it serves to this staff member. */
export type AcpMcpServer = { name: string; command: string; args: string[]; env: { name: string; value: string }[]; tools: readonly string[] };

/**
 * Whether a permission request is a call to this session's harness bridge.
 * Observed on agy 1.5.30 (bounded runtime test with two configured servers serving the same tool name, a native shell command
 * and an unknown tool): MCP calls arrive as agy's own `call_mcp_tool` tool, and agy routes the invocation to the server named in
 * rawInput.ServerName (each server's own log showed only the calls naming it); native tools arrive under their own names
 * (run_command, read_file) with no server. agy forwards an unknown ToolName to the server unchecked, so the tool must be one the
 * bridge serves. The server name is per session and unguessable, so a server in the user's own agy configuration cannot share it.
 * The bridge still authorizes every call against the session token.
 */
export function bridgeCall(p: any, activeSession: string | null, mcp: Pick<AcpMcpServer, 'name' | 'tools'>): boolean {
  const call = p?.toolCall, raw = call?.rawInput;
  return !!activeSession && p?.sessionId === activeSession && call?.name === 'call_mcp_tool' && !!raw && typeof raw === 'object'
    && raw.ServerName === mcp.name && typeof raw.ToolName === 'string' && mcp.tools.includes(raw.ToolName);
}
export type AcpTurnInput = {
  proc: AcpProcess; cwd: string; mcp: AcpMcpServer; systemPrompt: string; prompt: string;
  nativeTools: readonly string[];
  /** The session to continue, bound to this account and cwd by the caller; null starts one. */
  resumeId: string | null; importSource?: string | null; model: string | null; effort: string | null;
  /** Called once the session is known, before the prompt is sent, so a crash cannot lose it. */
  beforeFork?(): void;
  onForkSettings?(model: string | null, effort: string | null): void;
  onSession(id: string, how: 'new' | 'resume' | 'load' | 'replaced' | 'fork'): void;
  onTranscript(line: string): void;
  signal: AbortSignal;
};
export type AcpTurnResult = { sessionId: string | null; stopReason?: string; usage?: AcpUsage; error?: string; authRequired?: true; model?: string | null };

const optionValues = (o: any) => Array.isArray(o?.options) ? o.options.map((x: any) => x?.value).filter((v: unknown): v is string => typeof v === 'string') : [];

/**
 * The config writes that select a catalogue model (and effort) in an agy session. agy lists models both as base IDs with a
 * separate thinking level ("gemini-4-neon" + "high") and as combined IDs ("gemini-4-neon-high"); either is accepted. A model
 * the session does not offer is an error, never a silent fallback to another model.
 */
export function modelConfig(configOptions: unknown, model: string | null, effort: string | null): { writes: { configId: string; value: string }[]; error?: string } {
  const opts = Array.isArray(configOptions) ? configOptions : [];
  const modelOpt = opts.find((o: any) => o?.id === 'model' || o?.category === 'model');
  const levelOpt = opts.find((o: any) => o?.id === 'thought_level' || o?.category === 'thought_level');
  const models: string[] = optionValues(modelOpt), levels: string[] = optionValues(levelOpt);
  const writes: { configId: string; value: string }[] = [];
  let level = effort && levels.includes(effort) ? effort : null;
  if (model) {
    let base = models.includes(model) ? model : null;
    if (!base) {
      const m = levels.map(l => model.endsWith(`-${l}`) ? { b: model.slice(0, -(l.length + 1)), l } : null).find(x => x && models.includes(x.b));
      if (m) { base = m.b; level ??= m.l; }
    }
    if (!base) return { writes, error: `model ${model} is not offered by this Antigravity session${models.length ? ` (offered: ${models.join(', ')})` : ''}` };
    if (base !== modelOpt?.currentValue) writes.push({ configId: String(modelOpt.id), value: base });
  }
  if (level && levelOpt && level !== levelOpt.currentValue) writes.push({ configId: String(levelOpt.id), value: level });
  return { writes };
}

/** Run one prompt turn. One pending prompt, one terminal outcome; history replayed by session/load is not this turn's output. */
export async function runAcpTurn(input: AcpTurnInput): Promise<AcpTurnResult> {
  const { proc, cwd, mcp, signal } = input;
  let sessionId: string | null = null, replaying = false, prompting = false, text = '';
  const flush = () => { if (text.trim()) input.onTranscript(`THINKS ${text.trim()}`); text = ''; };
  const app = client({ name: 'headcount-harness' })
    .onNotification(methods.client.session.update, ({ params }) => {
      if (replaying || params.sessionId !== sessionId) return;
      const u: any = params.update;
      if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text ?? '';
      else if (u?.sessionUpdate === 'tool_call') {
        flush();
        const raw = u.rawInput ?? {};
        if (raw.ServerName !== mcp.name) input.onTranscript(`USES ${String(u.name ?? u.kind ?? 'tool')} ${String(u.title ?? '').slice(0, 300)}`);
      } else if (u?.sessionUpdate === 'tool_call_update' && (u.status === 'failed')) input.onTranscript(`USES ${String(u.title ?? 'tool')} → failed`);
    })
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      const p: any = params, raw = p?.toolCall?.rawInput ?? {};
      const pick = (kind: string) => (Array.isArray(p?.options) ? p.options : []).find((o: any) => o?.kind === kind)?.optionId;
      // agy routes MCP through its own tool names. The native allowlist grants no approval to a request carrying an MCP target.
      const native = prompting && sessionId === p?.sessionId && !Object.hasOwn(raw, 'ServerName') && input.nativeTools.includes(p?.toolCall?.name);
      const approved = !signal.aborted && (bridgeCall(p, sessionId, mcp) || native);
      const allow = approved ? pick('allow_once') : undefined;
      if (allow) return { outcome: { outcome: 'selected', optionId: allow } };
      if (!approved) input.onTranscript(`DENIED ${String(p?.toolCall?.title ?? p?.toolCall?.name ?? 'a tool')}: outside this Gemini turn's permission policy`);
      const reject = pick('reject_once');
      if (signal.aborted || !reject) return { outcome: { outcome: 'cancelled' } };
      return { outcome: { outcome: 'selected', optionId: reject } };
    });

  try {
    return await app.connectWith(proc.target as any, async ctx => {
      const call = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, reject) => {
        if (signal.aborted) reject(new Error('aborted by host'));
        signal.addEventListener('abort', () => reject(new Error('aborted by host')), { once: true });
      })]);
      const init: any = await call(ctx.request(methods.agent.initialize, { protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'headcount-harness', version: '1' } }));
      const caps = init?.agentCapabilities ?? {}, sessionCaps = caps.sessionCapabilities ?? {};
      // The role's guidance and the runtime's limits reach the model only through this append. Without it, no prompt runs.
      if (!caps._meta?.antigravity?.systemPrompt?.append)
        throw new Error('This Antigravity CLI does not accept harness guidance (no system-prompt append capability); update agy');
      const meta = { _meta: { antigravity: { systemPrompt: { append: input.systemPrompt } } } };
      const mcpServers = [{ name: mcp.name, command: mcp.command, args: mcp.args, env: mcp.env }];   // tools stays on this side
      let opened: any;
      const fresh = async (how: 'new' | 'replaced') => {
        opened = await call(ctx.request(methods.agent.session.new, { cwd, mcpServers, ...meta } as any));
        sessionId = String(opened.sessionId);
        input.onSession(sessionId, how);
      };
      if (input.importSource && !input.resumeId) {
        if (!sessionCaps.fork) throw new Error('This Antigravity CLI does not support native session forks.');
        input.beforeFork?.();
        replaying = true;
        try {
          opened = await call(ctx.request('session/fork', { sessionId: input.importSource, cwd, mcpServers, ...meta }));
        } finally { replaying = false; }
        if (typeof opened.sessionId !== 'string' || !opened.sessionId || opened.sessionId === input.importSource)
          throw new Error('Antigravity did not create a distinct fork.');
        const current = (key: string) => {
          const options = Array.isArray(opened.configOptions) ? opened.configOptions : [];
          const value = options.find((option: any) => option?.id === key || option?.category === key)?.currentValue;
          return typeof value === 'string' && value.length <= 160 ? value : null;
        };
        input.onForkSettings?.(input.model ?? current('model'), input.effort ?? current('thought_level'));
        sessionId = opened.sessionId;
        input.onSession(opened.sessionId, 'fork');
      } else if (input.resumeId && (sessionCaps.resume || caps.loadSession)) {
        try {
          if (sessionCaps.resume) opened = await call(ctx.request(methods.agent.session.resume, { sessionId: input.resumeId, cwd, mcpServers, ...meta } as any));
          else {
            replaying = true;
            sessionId = input.resumeId;
            try { opened = await call(ctx.request(methods.agent.session.load, { sessionId: input.resumeId, cwd, mcpServers, ...meta } as any)); }
            finally { replaying = false; }
          }
          sessionId = input.resumeId;
          input.onSession(sessionId, sessionCaps.resume ? 'resume' : 'load');
        } catch (e) {
          if (input.importSource || signal.aborted || !/not found|unknown session|no such|does not exist/i.test((e as Error).message)) throw e;
          input.onTranscript(`Antigravity no longer has session ${input.resumeId}; starting a new one (earlier history is not carried over)`);
          await fresh('replaced');
        }
      } else {
        if (input.resumeId && input.importSource) throw new Error('This Antigravity CLI cannot resume the imported session.');
        if (input.resumeId) input.onTranscript('Antigravity cannot resume sessions; starting a new one (earlier history is not carried over)');
        await fresh(input.resumeId ? 'replaced' : 'new');
      }
      const config = modelConfig(opened?.configOptions, input.model, input.effort);
      if (config.error) return { sessionId, error: config.error };
      for (const w of config.writes) await call(ctx.request(methods.agent.session.setConfigOption, { sessionId: sessionId!, configId: w.configId, value: w.value } as any));
      const onAbort = () => { if (sessionId) void ctx.notify(methods.agent.session.cancel, { sessionId }).catch(() => {}); };
      signal.addEventListener('abort', onAbort, { once: true });
      prompting = true;
      try {
        const r: any = await ctx.request(methods.agent.session.prompt, { sessionId: sessionId!, prompt: [{ type: 'text', text: input.prompt }] });
        flush();
        return { sessionId, stopReason: String(r?.stopReason ?? 'unknown'), usage: r?.usage ?? undefined };
      } finally { prompting = false; signal.removeEventListener('abort', onAbort); }
    });
  } catch (e) {
    flush();
    const message = (e as Error).message ?? String(e);
    return { sessionId, error: signal.aborted ? 'aborted by host' : message, ...(/authentication required|sign in/i.test(message) ? { authRequired: true as const } : {}) };
  }
}
