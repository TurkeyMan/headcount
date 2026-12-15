// Accounts are named sign-ins that agent sessions run under. This file turns an account into the environment
// for its runtime (Claude Code or Codex), talks to Codex's app-server, and reads each account's usage limits.
// Gemini accounts (T-311) have no runtime: their probe reads the model catalogue and says which usage is unavailable.
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { now } from './db.ts';
import type { Account, Harness } from './harness.ts';
import { hasProviderEntry, isProviderHome, enterProviderProbe } from './provider-entry.ts';
import { isRuntime, noRuntimeReason } from './providers.ts';

export type UsageWindow = { key?: string; duration_ms?: number; label: string; used_pct: number | null; resets_at: string | null };
/** A usage figure the account's credential cannot read. Shown as unavailable with its reason, never as zero. */
export type UnavailableUsage = { field: 'quota' | 'credits' | 'tokens'; reason: string };
export type AccountUsage = {
  ok: boolean; checked_at: string; identity?: string; plan?: string; windows: UsageWindow[]; unavailable?: UnavailableUsage[];
  models: { id: string; name?: string; default?: boolean; effort_levels?: string[]; default_effort?: string }[]; model_first_seen?: Record<string, string | null>; default_model?: string; note?: string; error?: string;
};

/** The environment a session of this account runs with. Secrets are read from the host's own environment, never stored. */
export function accountEnv(a: Account | null | undefined): { env: Record<string, string | undefined>; error?: string } {
  const env: Record<string, string | undefined> = { ...process.env };
  if (a && !isRuntime(a.provider)) return { env, error: `account "${a.name}" cannot run agent sessions: ${noRuntimeReason(a.provider)}` };
  if (!a || a.kind === 'default') return { env };
  if (a.kind === 'config_dir') { env[a.provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'] = a.value; return { env }; }
  if (!process.env[a.value]) return { env, error: `account "${a.name}" expects the environment variable ${a.value}, which is not set where the host runs` };
  env.ANTHROPIC_API_KEY = process.env[a.value];
  return { env };
}

/**
 * T-311: environment variables named by Gemini accounts hold API keys for the host-side catalogue probe only. No runtime uses
 * them, so they are withheld from every worker process (Claude, Codex and their shells). Disabled accounts count too.
 */
export function withheldKeyVariables(h: Harness): string[] {
  return h.accounts().filter(a => !isRuntime(a.provider) && a.kind === 'api_key_env' && a.value).map(a => a.value);
}

/** The account's environment for a worker or provider child process, minus withheld key variables (see also home-bootstrap workerEnv). */
export function accountProcessEnv(h: Harness, a: Account | null | undefined): { env: NodeJS.ProcessEnv; error?: string } {
  const { env, error } = accountEnv(a);
  // Windows variable names are case-insensitive; the copied object is not.
  const fold = (name: string) => process.platform === 'win32' ? name.toUpperCase() : name;
  const withheld = new Set(withheldKeyVariables(h).map(fold));
  for (const name of Object.keys(env)) if (withheld.has(fold(name))) delete env[name];
  return { env, ...(error ? { error } : {}) };
}

let codexBin: { cmd: string; pre: string[] } | undefined;
export function codexCommand(): { cmd: string; pre: string[] } {
  if (codexBin) return codexBin;
  const custom = process.env.HARNESS_CODEX_BIN;
  if (custom) return codexBin = /\.[cm]?js$/.test(custom) ? { cmd: process.execPath, pre: [custom] } : { cmd: custom, pre: [] };
  const found = (spawnSync(process.platform === 'win32' ? 'where' : 'which', ['codex'], { encoding: 'utf8' }).stdout ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (const f of found) {
    const js = join(dirname(f), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');   // npm shim: run the script directly, no shell
    if (existsSync(js)) return codexBin = { cmd: process.execPath, pre: [js] };
  }
  const exe = process.platform === 'win32' ? found.find(f => /\.exe$/i.test(f)) : found[0];
  if (exe) return codexBin = { cmd: exe, pre: [] };
  throw new Error('The Codex CLI was not found on PATH. Install it or set HARNESS_CODEX_BIN.');
}

/** A Codex app-server process spoken to over JSON-RPC on stdio. */
export class CodexServer {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private waiting = new Map<number, { ok: (v: any) => void; bad: (e: Error) => void; method: string }>();
  stderr = '';
  onNotify: (method: string, params: any) => void = () => {};
  exited: Promise<void>;

  constructor(opts: { env: Record<string, string | undefined>; config?: string[] }) {
    const { cmd, pre } = codexCommand();
    this.proc = spawn(cmd, [...pre, 'app-server', ...(opts.config ?? []).flatMap(c => ['-c', c])], { env: opts.env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc.stderr.on('data', d => { this.stderr = (this.stderr + d).slice(-4000); });
    this.exited = new Promise(done => {
      const end = (why: string) => { for (const w of this.waiting.values()) w.bad(new Error(`Codex exited during ${w.method}${why ? `: ${why}` : ''}`)); this.waiting.clear(); done(); };
      this.proc.on('exit', () => end(''));
      this.proc.on('error', e => end(e.message));
    });
    this.proc.stdin.on('error', () => {});
    createInterface({ input: this.proc.stdout }).on('line', line => {
      let m: any; try { m = JSON.parse(line); } catch { return; }
      if (m.id !== undefined && !m.method) {
        const w = this.waiting.get(m.id); this.waiting.delete(m.id);
        if (w) m.error ? w.bad(new Error(`${w.method}: ${m.error.message ?? JSON.stringify(m.error)}`)) : w.ok(m.result);
      } else if (m.id !== undefined) {
        // the server asks us something. Sessions run with approvals off, so anything that still asks is refused.
        if (/requestApproval$/.test(m.method)) this.write({ id: m.id, result: { decision: 'decline' } });
        else this.write({ id: m.id, error: { code: -32601, message: 'Not supported by the harness' } });
      } else if (m.method) { try { this.onNotify(m.method, m.params); } catch { /* a bad handler must not kill the reader */ } }
    });
  }
  private write(o: unknown) { if (this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(o) + '\n'); }
  request<T = any>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    return new Promise<T>((ok, bad) => {
      const id = ++this.nextId, timer = setTimeout(() => { this.waiting.delete(id); bad(new Error(`${method} timed out`)); }, timeoutMs);
      this.waiting.set(id, { ok: v => { clearTimeout(timer); ok(v); }, bad: e => { clearTimeout(timer); bad(e); }, method });
      this.write({ id, method, params });
    });
  }
  notify(method: string, params?: unknown) { this.write({ method, params }); }
  async init() { await this.request('initialize', { clientInfo: { name: 'harness', title: 'Harness', version: '1.0.0' } }); this.notify('initialized'); }
  kill() { try { this.proc.kill(); } catch { /* already gone */ } }
}

const iso = (seconds: number | null | undefined) => seconds ? new Date(seconds * 1000).toISOString() : null;
const spanLabel = (mins: number | null | undefined) => !mins ? 'Limit' : mins === 300 ? '5-hour' : mins === 10080 ? 'Weekly' : mins % 1440 === 0 ? `${mins / 1440}-day` : `${Math.round(mins / 60)}-hour`;

type CodexModel = {
  id?: string; model?: string; displayName?: string; isDefault?: boolean; hidden?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[]; defaultReasoningEffort?: string;
};

async function codexPickerModels(srv: CodexServer) {
  const models: CodexModel[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page: { data?: CodexModel[]; nextCursor?: string | null } =
      await srv.request('model/list', { includeHidden: false, ...(cursor ? { cursor } : {}) });
    models.push(...(page.data ?? []).filter(model => !model.hidden));
    cursor = page.nextCursor || undefined;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  } while (cursor);
  return models;
}

async function probeCodex(h: Harness, a: Account): Promise<AccountUsage> {
  const env = h.context.childEnv(accountProcessEnv(h, a).env), srv = new CodexServer({ env });
  try {
    await srv.init();
    const acct = (await srv.request('account/read', {})).account;
    if (!acct) return { ok: false, checked_at: now(), windows: [], models: [], error: 'Not signed in' };
    const [limits, models] = await Promise.all([srv.request('account/rateLimits/read').catch(() => null), codexPickerModels(srv).catch(() => [])]);
    const windows: UsageWindow[] = [], notes: string[] = [];
    const byId = Object.entries((limits?.rateLimitsByLimitId ?? (limits?.rateLimits ? { codex: limits.rateLimits } : {})) as Record<string, any>);
    for (const [limitId, l] of byId) {
      const prefix = l.limitName ? `${l.limitName}, ` : '';
      for (const [slot, w] of [['primary', l.primary], ['secondary', l.secondary]] as const) if (w) windows.push({ key: `codex:${limitId}:${slot}:${w.windowDurationMins ?? 'unknown'}`, duration_ms: w.windowDurationMins ? w.windowDurationMins * 60_000 : undefined, label: prefix + spanLabel(w.windowDurationMins), used_pct: w.usedPercent ?? null, resets_at: iso(w.resetsAt) });
      if (l.rateLimitReachedType) notes.push(String(l.rateLimitReachedType).replace(/_/g, ' '));
      if (l.credits?.hasCredits) notes.push(l.credits.unlimited ? 'unlimited credits' : `credits ${l.credits.balance}`);
    }
    return { ok: true, checked_at: now(), identity: acct.email ?? acct.type, plan: acct.planType ?? acct.type, windows,
      models: models.flatMap(m => { const id = m.id ?? m.model; return id ? [{ id, name: m.displayName, default: !!m.isDefault,
        effort_levels: m.supportedReasoningEfforts?.map(option => option.reasoningEffort), default_effort: m.defaultReasoningEffort }] : []; }),
      default_model: models.find(m => m.isDefault)?.id ?? models.find(m => m.isDefault)?.model, note: notes.join('; ') || undefined };
  } finally { srv.kill(); }
}

async function probeClaude(h: Harness, a: Account): Promise<AccountUsage> {
  const accountEnvironment = accountProcessEnv(h, a);
  const { error } = accountEnvironment, env = h.context.childEnv(accountEnvironment.env);
  if (error) return { ok: false, checked_at: now(), windows: [], models: [], error };
  const ac = new AbortController();
  let release!: () => void;
  const hold = new Promise<void>(r => { release = r; });
  // a session that is never given a prompt: it answers control requests and spends nothing
  const q = query({ prompt: (async function* (): AsyncGenerator<SDKUserMessage> { await hold; })(), options: { cwd: h.context.home, env, settingSources: [], abortController: ac } });
  void (async () => { try { for await (const _ of q) { /* drain */ } } catch { /* closed */ } })();
  const within = <T>(p: Promise<T>) => Promise.race([p, new Promise<T>((_, bad) => setTimeout(() => bad(new Error('timed out')), 45_000))]);
  try {
    const u = await within(q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
    const [info, models] = await Promise.all([within(q.accountInfo()).catch(() => null), within(q.supportedModels()).catch(() => [])]);
    const windows: UsageWindow[] = [], rl = u.rate_limits as Record<string, any> | null;
    const add = (label: string, w: any, key: string, duration_ms?: number) => { if (w && w.utilization != null) windows.push({ key: `claude:${key}`, duration_ms, label, used_pct: w.utilization_precise ?? w.utilization, resets_at: w.resets_at ?? null }); };
    if (rl) {
      add('5-hour', rl.five_hour, 'five_hour', 5 * 3600_000); add('Weekly', rl.seven_day, 'seven_day', 7 * 86400_000); add('Weekly, Opus', rl.seven_day_opus, 'seven_day_opus', 7 * 86400_000); add('Weekly, Sonnet', rl.seven_day_sonnet, 'seven_day_sonnet', 7 * 86400_000);
      for (const m of rl.model_scoped ?? []) add(m.display_name, m, `model:${m.model ?? m.display_name}`);
      if (rl.extra_usage?.is_enabled) add('Extra usage', rl.extra_usage, 'extra_usage');
    }
    return { ok: true, checked_at: now(), identity: info?.email ?? info?.organization ?? undefined, plan: u.subscription_type ?? info?.subscriptionType ?? (info?.apiKeySource ? 'API key' : undefined), windows,
      models: (models ?? []).filter(m => m.value !== 'default').map(m => ({ id: m.resolvedModel || m.value, name: m.displayName,
        effort_levels: m.supportsEffort === false ? undefined : m.supportedEffortLevels })).filter((m, i, all) => all.findIndex(x => x.id === m.id) === i),
      default_model: (d => d?.resolvedModel || d?.description?.replace(/\s*[·•|].*$/, '').trim() || undefined)((models ?? []).find(m => m.value === 'default')),
      note: u.rate_limits_available ? undefined : 'Plan limits do not apply to this account (API key or third-party provider)' };
  } finally { release(); ac.abort(); }
}

// ── Gemini (T-311): catalogue and usage only ──
// Google documents models.list at https://aistudio.google.com/api-reference/models and project-scoped rate limits, viewable
// only in AI Studio, at https://aistudio.google.com/docs/rate-limits. Prepaid balance is managed only in AI Studio Billing.
export const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
export const GEMINI_PROBE_TIMEOUT_MS = 30_000, GEMINI_MAX_PAGES = 20;
export const GEMINI_UNAVAILABLE: UnavailableUsage[] = [
  { field: 'quota', reason: 'The Gemini API reports no rate-limit usage or remaining quota to an API key. Limits apply per Google Cloud project; see Google AI Studio.' },
  { field: 'credits', reason: 'Prepaid credit balance and spend are shown only in Google AI Studio and Cloud Billing; no API-key endpoint reports them.' },
  { field: 'tokens', reason: 'No harness sessions run on Gemini, so the ledger records no Gemini tokens.' },
];
type GeminiModel = { name?: unknown; displayName?: unknown; supportedGenerationMethods?: unknown };

/** Text from a provider response with the key removed wherever it appears, cut short. */
const sanitized = (text: string, key: string) => (key ? text.split(key).join('[key]') : text).replace(/\s+/g, ' ').trim().slice(0, 300);

export async function probeGemini(a: Account): Promise<AccountUsage> {
  const fail = (error: string): AccountUsage => ({ ok: false, checked_at: now(), windows: [], models: [], error });
  if (a.kind !== 'api_key_env') return fail('Gemini accounts need kind api_key_env');
  const key = process.env[a.value];
  if (!key) return fail(`account "${a.name}" expects the environment variable ${a.value}, which is not set where the host runs`);
  const signal = AbortSignal.timeout(GEMINI_PROBE_TIMEOUT_MS), models: AccountUsage['models'] = [], seen = new Set<string>();
  let pageToken: string | undefined;
  try {
    for (let page = 0; ; page++) {
      if (page >= GEMINI_MAX_PAGES) return fail(`Gemini model list did not end within ${GEMINI_MAX_PAGES} pages`);
      const url = new URL('/v1beta/models', GEMINI_ORIGIN);
      url.searchParams.set('pageSize', '1000');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      // The key goes in a header, never the URL, so it cannot reach logs, errors or redirects; redirects are refused.
      const res = await globalThis.fetch(url, { headers: { 'x-goog-api-key': key, accept: 'application/json' }, redirect: 'error', signal });
      const text = await res.text();
      let body: any; try { body = JSON.parse(text); } catch { body = null; }
      if (!res.ok) {
        const detail = body?.error ? [body.error.status ?? body.error.code, body.error.message].filter(Boolean).join(': ') : res.statusText;
        return fail(sanitized(`Gemini API HTTP ${res.status}${detail ? ` ${detail}` : ''}`, key));
      }
      if (!body || typeof body !== 'object' || (body.models !== undefined && !Array.isArray(body.models))) return fail('Gemini API returned an unreadable model list');
      for (const m of (body.models ?? []) as GeminiModel[]) {
        if (typeof m?.name !== 'string' || !Array.isArray(m.supportedGenerationMethods) || !m.supportedGenerationMethods.includes('generateContent')) continue;
        const id = m.name.replace(/^models\//, '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({ id, ...(typeof m.displayName === 'string' && m.displayName ? { name: m.displayName } : {}) });
      }
      const next = typeof body.nextPageToken === 'string' && body.nextPageToken ? body.nextPageToken : undefined;
      if (!next) break;
      if (next === pageToken) return fail('Gemini API repeated a page token');
      pageToken = next;
    }
  } catch (e) {
    const err = e as Error;
    return fail(sanitized(err.name === 'TimeoutError' || err.name === 'AbortError' ? `Gemini model list timed out after ${GEMINI_PROBE_TIMEOUT_MS / 1000}s` : `Gemini API unreachable: ${err.message}`, key));
  }
  return { ok: true, checked_at: now(), plan: 'Gemini API key', windows: [], unavailable: GEMINI_UNAVAILABLE, models,
    note: 'Model list only. Quota, credit balance and token usage are unavailable for Gemini API keys; no agent sessions run on Gemini.' };
}

const refreshers = new WeakMap<Harness, Map<number, Promise<AccountUsage>>>();
/** Read one account's identity, limits and models, and store the result on the account. */
export function refreshAccount(h: Harness, a: Account): Promise<AccountUsage> {
  if (isProviderHome(h) && !hasProviderEntry(h)) return Promise.resolve({ ok: false, checked_at: now(), windows: [], models: [], error: 'Coordinated enrollment/reconciliation required; no legacy probe' });
  let inFlight = refreshers.get(h);
  if (!inFlight) { inFlight = new Map(); refreshers.set(h, inFlight); }
  const pending = inFlight;
  let p = pending.get(a.id);
  if (!p) {
    const provider = a.provider;
    p = (!isRuntime(provider)
      // A coordinated home has no direct provider calls and its contract carries no Gemini probe (no fallback).
      ? hasProviderEntry(h) ? Promise.resolve<AccountUsage>({ ok: false, checked_at: now(), windows: [], models: [], error: 'Coordinated provider has no Gemini catalogue probe' })
        : provider === 'gemini' ? probeGemini(a) : Promise.resolve<AccountUsage>({ ok: false, checked_at: now(), windows: [], models: [], error: `No probe for provider ${provider}` })
      : hasProviderEntry(h) ? enterProviderProbe(h, a.id, provider).then(result => result.kind === 'completed'
      ? result.value : { ok: false, checked_at: now(), windows: [], models: [], error: `Coordinated probe ${result.kind}: ${result.reason}` })
      : provider === 'codex' ? probeCodex(h, a) : probeClaude(h, a))
      .catch((e: Error): AccountUsage => ({ ok: false, checked_at: now(), windows: [], models: [], error: e.message.slice(0, 300) }))
      .then(u => { h.setAccountUsage(a.id, u); return u; }).finally(() => { pending.delete(a.id); });
    pending.set(a.id, p);
  }
  return p;
}
// T-234: a disabled account keeps its last reading; it is not probed (a live session that hits a limit on it still refreshes via pauseFor).
export const refreshAccounts = (h: Harness, name?: string) => Promise.all(h.accounts().filter(a => !a.disabled_at && (!name || a.name === name)).map(a => refreshAccount(h, a)));
