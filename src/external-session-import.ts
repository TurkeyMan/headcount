import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { client, methods } from '@agentclientprotocol/sdk';
import { z } from 'zod';
import { accountProcessEnv, CodexRequestError, CodexServer } from './accounts.ts';
import { spawnAgyAcp } from './gemini-runtime.ts';
import { HarnessError, type Account, type Harness } from './harness.ts';
import { isRunnable, PROVIDER_LABEL } from './providers.ts';
import { IMPORT_PROFILE_CHANGED, nativeProfileDir, nativeSessionProfile } from './native-session-profile.ts';
import { applyMemories, claudeFolderFor, previewRows, readClaudeMemories, suggestedFolders } from './claude-memories.ts';
import { agyBucket, agyModelBucket } from './agy-accounts.ts';
import { workerEnv } from './home-bootstrap.ts';
import { canonicalIfAvailable, containsPath } from './worker-workdirs.ts';
import { CodexForkHistoryError, recordsFor } from './records.ts';

const profileHelper = fileURLToPath(new URL('./claude-session-profile.ts', import.meta.url));
const nativeId = z.string().regex(/^[A-Za-z0-9_-]{1,180}$/);
const identifier = z.string().trim().min(1).max(80);
const boundedString = (value: unknown, max: number) => typeof value === 'string'
  ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';
const envFor = (h: Harness, account: Account) => {
  const { env, error } = accountProcessEnv(h, account);
  if (error) throw new HarnessError(error);
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^HARNESS_/i.test(key)));
};

export async function claudeProfile(env: NodeJS.ProcessEnv, args: string[]): Promise<unknown> {
  const { stdout } = await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', profileHelper, ...args],
    { env, timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  return JSON.parse(stdout);
}

export async function forkClaudeSession(env: NodeJS.ProcessEnv, source: string, cwd: string): Promise<string> {
  const { id } = z.object({ id: nativeId }).parse(await claudeProfile(env, ['fork', source, cwd]));
  if (id === source) throw new Error('Claude Code did not create a distinct fork.');
  return id;
}

type NativeRow = { id: unknown; title?: unknown; cwd?: unknown; model?: unknown; effort?: unknown; updated?: unknown };
type CodexThreadPage = {
  data: { id: unknown; cwd?: unknown; name?: unknown; preview?: unknown; model?: unknown;
    reasoningEffort?: unknown; updatedAt?: number }[];
  nextCursor?: string | null;
};
type ExternalSession = { id: string; profile: string; title: string; cwd: string; model: string | null; effort: string | null;
  updated: number | null; launch: 'original' | 'home' | 'unavailable'; liveCheckout: boolean };
/** Native rows for an account. With `source`, the result must include that session if it is listed; other rows may appear. */
export type NativeSessionList = (h: Harness, account: Account, source?: string) => Promise<NativeRow[]>;
/** The picker's cached answer: the last native listing filtered for this request, and whether a refresh is running. */
export type CachedSessionList = { sessions: ExternalSession[]; refreshing: boolean; refresh_error?: string };
/** One native profile's last listing. Rows stay unfiltered; eligibility is applied to every answer. */
type Snapshot = { profile: string; rows: NativeRow[] | null; refreshing: Promise<void> | null; error: string | null };

const listFailure = (error: unknown) => error instanceof HarnessError ? error
  : new HarnessError('Could not list sessions from the selected account. Check the runtime installation and sign-in.');

/**
 * A Codex listing that failed, described by where and how it stopped. The message holds only the phase, the cause class,
 * timing and counts, so it can be logged without session titles, folders or runtime output.
 */
export class NativeListingError extends Error {
  readonly phase: string;
  readonly reason: 'deadline' | 'timeout' | 'exit' | 'error';
  constructor(phase: string, reason: NativeListingError['reason'], ms: number, pages: number, rows: number) {
    super(`stopped at ${phase} by ${reason} after ${ms} ms (${pages} pages, ${rows} rows read)`);
    this.phase = phase;
    this.reason = reason;
  }
}

const codexRow = (t: CodexThreadPage['data'][number]): NativeRow => ({ id: t.id, title: t.name || t.preview, cwd: t.cwd,
  model: t.model, effort: t.reasoningEffort, updated: t.updatedAt && t.updatedAt * 1000 });

/**
 * One unarchived Codex thread by id, or null when the answer can't be trusted. A runtime that honours `includedThreadIds`
 * answers with exactly that one row and a null cursor. One that ignores the filter answers with other threads or a cursor,
 * and one that rejects it answers with an error. An empty answer may only mean Codex's thread index lags its sessions.
 * In every such case the caller confirms with the bounded scan.
 */
async function codexThread(request: () => Promise<CodexThreadPage>, source: string): Promise<NativeRow[] | null> {
  let page: CodexThreadPage;
  try { page = await request(); }
  catch (error) {
    if (error instanceof CodexRequestError) return null;
    throw error;
  }
  const { data, nextCursor } = page ?? {};
  if (!Array.isArray(data) || data.length !== 1 || nextCursor !== null || data[0]?.id !== source) return null;
  return [codexRow(data[0])];
}

/** How many times a background refresh lists before it reports a failure. A cold App Server can miss its first deadline. */
const REFRESH_ATTEMPTS = 2;

/**
 * Lists an account's native sessions. A Codex listing must finish within `deadlineMs`, from spawn to its last page. At
 * the deadline the listing fails at once, whether or not the App Server has exited, and nothing it answers later is read.
 */
export const nativeSessionList = (deadlineMs = 15_000,
  server = (env: NodeJS.ProcessEnv) => new CodexServer({ env })): NativeSessionList => async (h, account, source) => {
  const env = envFor(h, account);
  if (account.provider === 'claude') return z.array(z.object({ id: nativeId, title: z.string().optional(), cwd: z.string().optional(),
    model: z.string().optional(), effort: z.string().optional(), updated: z.number().optional() })).parse(await claudeProfile(env, ['list']));
  if (account.provider === 'codex') {
    const started = Date.now();
    let phase = 'start', pages = 0, overdue = false;
    const rows = new Map<unknown, NativeRow>();
    let srv: CodexServer | undefined, timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, fail) => {
      timer = setTimeout(() => { overdue = true; fail(new Error('deadline')); srv?.kill(); }, deadlineMs);
    });
    const within = <T>(step: Promise<T>) => Promise.race([step, expired]);
    try {
      srv = server(env);
      phase = 'initialize';
      await within(srv.init());
      if (source) {
        phase = 'lookup';
        const exact = await codexThread(() => within(srv!.request<CodexThreadPage>('thread/list',
          { limit: 2, sortKey: 'updated_at', archived: false, includedThreadIds: [source] }, deadlineMs)), source);
        if (exact) return exact;
      }
      const cursors = new Set<string>();
      let cursor: string | undefined;
      // Read a bounded recent window. Eligibility and search apply before the picker limit.
      for (let page = 0; page < 20; page++) {
        phase = `page ${page + 1}`;
        const { data, nextCursor }: CodexThreadPage = await within(srv.request('thread/list',
          { limit: 160, sortKey: 'updated_at', archived: false, ...(cursor ? { cursor } : {}) }, deadlineMs));
        pages++;
        for (const t of data.slice(0, 160)) if (!rows.has(t.id)) rows.set(t.id, codexRow(t));
        // A single-session lookup can stop once the window has reached that session.
        if (source && rows.has(source)) break;
        if (!nextCursor || cursors.has(nextCursor)) break;
        cursors.add(nextCursor);
        cursor = nextCursor;
      }
      return [...rows.values()];
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const reason = overdue ? 'deadline' : / timed out$/.test(message) ? 'timeout' : /^Codex exited/.test(message) ? 'exit' : 'error';
      throw new NativeListingError(phase, reason, Date.now() - started, pages, rows.size);
    } finally { clearTimeout(timer); srv?.kill(); }
  }

  const proc = spawnAgyAcp(env, tmpdir());
  const timer = setTimeout(() => proc.kill(), 15_000);
  try {
    return await client({ name: 'headcount-session-import' }).connectWith(proc.target as any, async ctx => {
      const init = await ctx.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {},
        clientInfo: { name: 'headcount-session-import', version: '1' } });
      const capabilities = init.agentCapabilities as { sessionCapabilities?: { list?: object; fork?: object };
        _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } } } | undefined;
      if (!capabilities?.sessionCapabilities?.list || !capabilities.sessionCapabilities.fork ||
          !capabilities._meta?.antigravity?.systemPrompt?.append)
        throw new HarnessError('This Antigravity CLI cannot list and fork sessions with Headcount guidance. Update agy.');
      const { sessions } = await ctx.request(methods.agent.session.list, {});
      return sessions.map(s => {
        const meta = s._meta?.antigravity as { model?: unknown; thoughtLevel?: unknown } | undefined;
        return { id: s.sessionId, title: s.title, cwd: s.cwd, updated: s.updatedAt ? Date.parse(s.updatedAt) : null,
          model: meta?.model, effort: meta?.thoughtLevel };
      });
    });
  } finally { clearTimeout(timer); proc.kill(); }
};

export class SessionImports {
  constructor(peers: readonly Harness[], listNative = nativeSessionList(),
    checkout = resolve(import.meta.dirname, '..'), temp = tmpdir(), log: (line: string) => void = console.error) {
    this.peers = peers;
    this.listNative = listNative;
    this.checkout = checkout;
    this.temp = temp;
    this.log = log;
  }
  private readonly log: (line: string) => void;
  private readonly peers: readonly Harness[];
  private readonly listNative: NativeSessionList;
  private readonly checkout: string;
  private readonly temp: string;

  private readonly importing = new Set<string>();
  /** Codex listings by company and account. A changed native profile replaces the entry instead of reusing it. */
  private readonly snapshots = new Map<string, Snapshot>();

  private requireHuman(h: Harness, by: number) {
    if (!h.canManageAdditionalWorkdirs(by)) throw new HarnessError('Only a human manager can import external sessions.');
  }

  accounts(h: Harness, by: number) {
    this.requireHuman(h, by);
    return h.accounts().filter(a => !a.disabled_at && a.kind !== 'api_key_env' && isRunnable(a))
      .map(a => ({ name: a.name, provider: a.provider, runtime: PROVIDER_LABEL[a.provider] }));
  }

  /** A Claude account this human manager may read memories from. */
  private claudeAccount(h: Harness, by: number, name: unknown): Account {
    if (typeof name !== 'string' || !this.accounts(h, by).some(a => a.name === name && a.provider === 'claude'))
      throw new HarnessError('Choose a runnable Claude account.');
    return h.account(name);
  }

  /**
   * Where a session's memories can go: the role's project first, otherwise the role, then the new worker's personal
   * memories. A company-wide role also offers every project.
   */
  private memoryScopes(h: Harness, position: string) {
    const pos = h.position(position), project = h.roleProject(pos);
    const projects = project ? [project]
      : h.db.all<{ slug: string; name: string }>(`SELECT slug,name FROM projects WHERE status<>'complete' ORDER BY slug`);
    const role = { scope: pos.slug, label: `Role: ${pos.title}` };
    const scopes = projects.map(p => ({ scope: 'P:' + p.slug, label: `Project: ${p.name}` }));
    return [...(project ? scopes : [role, ...scopes]), ...(project ? [role] : []), { scope: 'worker', label: 'The imported worker (personal)' }];
  }

  /** Resolve a write scope, or null for the worker an import is about to create. */
  private memoryTarget(h: Harness, by: number, scope: unknown) {
    if (scope === 'worker') return null;
    if (typeof scope !== 'string' || !scope.trim() || scope.length > 120) throw new HarnessError('Choose where to put the memories.');
    return h.ctxScope(h.staff(by), scope, true);
  }

  /** Session import: the memories Claude Code keeps for a session's working folder, compared with the chosen scope. */
  memoryPreview(h: Harness, by: number, raw: unknown) {
    this.requireHuman(h, by);
    const input = z.object({ account: identifier, cwd: z.string().min(1).max(1024), position: identifier,
      scope: z.string().max(120).optional() }).safeParse(raw);
    if (!input.success) throw new HarnessError('Choose a Claude session first.');
    const p = input.data, account = this.claudeAccount(h, by, p.account);
    if (!isAbsolute(p.cwd)) throw new HarnessError('Choose a Claude session first.');
    const scopes = this.memoryScopes(h, p.position);
    const scope = p.scope ?? scopes[0].scope;
    if (!scopes.some(s => s.scope === scope)) throw new HarnessError('Choose where to put the memories.');
    const target = this.memoryTarget(h, by, scope);
    const folder = claudeFolderFor(nativeProfileDir(account), p.cwd);
    if (!folder) return { folder: null, scope, scopes, rows: [] };
    return { folder, scope, scopes, rows: previewRows(h, target, readClaudeMemories(nativeProfileDir(account), folder)) };
  }

  /** Project Settings: Claude project folders with memories, those matching the project's paths first. */
  memoryFolders(h: Harness, by: number, raw: unknown) {
    this.requireHuman(h, by);
    const input = z.object({ account: identifier, project: identifier }).safeParse(raw);
    if (!input.success) throw new HarnessError('Choose a Claude account.');
    const account = this.claudeAccount(h, by, input.data.account);
    const project = h.project(input.data.project);
    h.ctxScope(h.staff(by), 'P:' + project.slug, true);
    return { folders: suggestedFolders(h, account, project.slug) };
  }

  private memoryInput(h: Harness, by: number, raw: unknown) {
    this.requireHuman(h, by);
    const input = z.object({ account: identifier, folder: z.string().min(1).max(255), scope: z.string().min(1).max(120),
      keys: z.array(z.string().max(80)).max(500).optional() }).safeParse(raw);
    if (!input.success) throw new HarnessError('Choose a Claude account and project folder.');
    const p = input.data, account = this.claudeAccount(h, by, p.account);
    return { ...p, target: this.memoryTarget(h, by, p.scope)!, read: readClaudeMemories(nativeProfileDir(account), p.folder) };
  }

  /** Project Settings: what importing a folder into a scope would add, update or leave unchanged. */
  memoryFolderPreview(h: Harness, by: number, raw: unknown) {
    const { folder, target, read } = this.memoryInput(h, by, raw);
    if (!target) throw new HarnessError('Choose where to put the memories.');
    return { folder, scope: target.scope, rows: previewRows(h, target, read) };
  }

  /** Project Settings: import the chosen memories of a folder, without importing any session. */
  memoryFolderImport(h: Harness, by: number, raw: unknown) {
    const { folder, target, read, keys, scope } = this.memoryInput(h, by, raw);
    if (!target || !keys) throw new HarnessError('Preview the memories before importing them.');
    return { folder, ...applyMemories(h, h.staff(by), scope, read, keys) };
  }

  /** The account a human manager chose, with the native profile it resolves to now. */
  private chosen(h: Harness, by: number, name: string) {
    this.requireHuman(h, by);
    if (!this.accounts(h, by).some(a => a.name === name)) throw new HarnessError('Choose a runnable account with a session profile.');
    const account = h.account(name);
    return { account, profile: nativeSessionProfile(account) };
  }

  private async select(h: Harness, by: number, name: string, source?: string) {
    const { account, profile } = this.chosen(h, by, name);
    let native: NativeRow[];
    try { native = await this.listNative(h, account, source); }
    catch (error) { throw listFailure(error); }
    if (nativeSessionProfile(h.account(name)) !== profile) throw new HarnessError(IMPORT_PROFILE_CHANGED);
    return { account, rows: this.eligible(h, account, profile, native, source) };
  }

  /** Native rows this company may import now: not owned by any mounted company, outside worker homes, and launchable. */
  private eligible(h: Harness, account: Account, profile: string, native: readonly NativeRow[], source?: string) {
    const companies = new Set([h, ...this.peers]);
    const owned = new Set<string>();
    const homes = [...companies].map(company => canonicalIfAvailable(company.context.homesDir) ?? company.context.homesDir);
    for (const company of companies) {
      const ids = company.db.all<{ id: string }>(`SELECT sdk_session_id AS id FROM sessions WHERE (runtime=? OR runtime IS NULL) AND sdk_session_id IS NOT NULL
        UNION SELECT import_source FROM sessions WHERE import_provider=? AND import_source IS NOT NULL
          AND (import_pending=0 OR status<>'done')
        UNION SELECT import_fork FROM sessions WHERE import_provider=? AND import_fork IS NOT NULL`, account.provider, account.provider, account.provider);
      for (const { id } of ids) owned.add(id);
    }
    const rows: ExternalSession[] = [];
    const checkout = canonicalIfAvailable(this.checkout) ?? this.checkout;
    const temp = canonicalIfAvailable(this.temp) ?? this.temp;
    // Many sessions share a folder. Check each folder once per answer, so cached polls stay cheap.
    const folders = new Map<string, Pick<ExternalSession, 'cwd' | 'launch' | 'liveCheckout'> | null>();
    const folder = (raw: string) => {
      const actual = canonicalIfAvailable(raw);
      if (homes.some(home => containsPath(home, raw) || actual && containsPath(home, actual))) return null;
      if (account.provider === 'claude') {
        if (!actual || containsPath(this.temp, raw) || containsPath(temp, actual)) return null;
        try { if (!statSync(actual).isDirectory()) return null; }
        catch { return null; }
      }
      let cwd = raw, launch: ExternalSession['launch'] = 'original';
      try { cwd = h.importWorkdir(cwd); } catch { launch = account.provider === 'codex' ? 'home' : 'unavailable'; }
      return { cwd, launch, liveCheckout: containsPath(checkout, actual ?? cwd) || containsPath(actual ?? cwd, checkout) };
    };
    for (const row of native) {
      const id = nativeId.safeParse(row.id);
      if (!id.success || (source && id.data !== source) || owned.has(id.data) ||
          typeof row.cwd !== 'string' || !isAbsolute(row.cwd) || row.cwd.length > 1024) continue;
      if (!folders.has(row.cwd)) folders.set(row.cwd, folder(row.cwd));
      const place = folders.get(row.cwd);
      if (!place) continue;
      const model = boundedString(row.model, 160) || null;
      if (account.provider === 'gemini' && model && agyModelBucket(model) !== agyBucket(account)) continue;
      const effort = boundedString(row.effort, 20) || null;
      rows.push({ id: id.data, profile, title: boundedString(row.title, 180) || basename(place.cwd), ...place, model, effort,
        updated: typeof row.updated === 'number' && row.updated > 0 && row.updated <= 8.64e15 ? row.updated : null });
    }
    return rows;
  }

  async list(h: Harness, by: number, name: string, query = '', groupTitles = false) {
    return this.pick((await this.select(h, by, name)).rows, query, groupTitles);
  }

  /**
   * The picker's fast path. Codex answers at once from the profile's last listing, filtered for this caller now. `refresh`
   * starts a background listing unless one is already running; a cold profile starts one by itself. Searches and polls share
   * the profile's listing and its running refresh. Other runtimes list directly and never report a refresh.
   */
  async cachedList(h: Harness, by: number, name: string, query = '', groupTitles = false, refresh = false): Promise<CachedSessionList> {
    const { account, profile } = this.chosen(h, by, name);
    if (account.provider !== 'codex') return { sessions: await this.list(h, by, name, query, groupTitles), refreshing: false };
    const key = `${h.context.id}/${account.id}`;
    let snapshot = this.snapshots.get(key);
    if (snapshot?.profile !== profile) this.snapshots.set(key, snapshot = { profile, rows: null, refreshing: null, error: null });
    if (!snapshot.refreshing && (refresh || (!snapshot.rows && !snapshot.error))) this.refresh(h, name, account, snapshot);
    const sessions = this.pick(this.eligible(h, account, profile, snapshot.rows ?? []), query, groupTitles);
    return { sessions, refreshing: !!snapshot.refreshing, ...(snapshot.error ? { refresh_error: snapshot.error } : {}) };
  }

  /**
   * One background listing for the snapshot. A failure Headcount did not report itself, such as a deadline or an App
   * Server exit, is retried once in the same refresh, so opens and polls keep sharing it. Each failed attempt is logged
   * by phase and timing only.
   */
  private refresh(h: Harness, name: string, account: Account, snapshot: Snapshot) {
    snapshot.error = null;
    const label = `${h.context.id}/${account.name}`;
    snapshot.refreshing = (async () => {
      try {
        for (let attempt = 1; ; attempt++) {
          const started = Date.now();
          try {
            const rows = await this.listNative(h, account);
            // Rows read from a profile that changed meanwhile belong to neither profile.
            if (nativeSessionProfile(h.account(name)) !== snapshot.profile) throw new HarnessError(IMPORT_PROFILE_CHANGED);
            snapshot.rows = rows;
            if (attempt > 1) this.log(`[session-import] ${label}: Codex listing recovered on attempt ${attempt} in ${Date.now() - started} ms`);
            return;
          } catch (error) {
            if (error instanceof HarnessError) throw error;
            const detail = error instanceof NativeListingError ? error.message
              : `failed after ${Date.now() - started} ms (${error instanceof Error ? error.name : typeof error})`;
            const last = attempt >= REFRESH_ATTEMPTS || nativeSessionProfile(h.account(name)) !== snapshot.profile;
            this.log(`[session-import] ${label}: Codex listing attempt ${attempt} of ${REFRESH_ATTEMPTS} ${detail}; ${last ? 'giving up' : 'retrying'}`);
            if (last) throw error;
          }
        }
      } catch (error) {
        snapshot.error = listFailure(error).message;
      } finally {
        snapshot.refreshing = null;
      }
    })();
  }

  private pick(rows: ExternalSession[], query: string, groupTitles: boolean) {
    const needle = query.trim().slice(0, 256).toLowerCase();
    if (groupTitles && !needle) {
      const titles = new Set<string>();
      return rows.filter(({ title }) => {
        const key = title.trim().replace(/\s+/g, ' ').toLowerCase();
        if (titles.has(key)) return false;
        titles.add(key);
        return true;
      }).slice(0, 160);
    }
    return rows.filter(row => [row.title, row.cwd, row.id].some(value => value.toLowerCase().includes(needle))).slice(0, 160);
  }

  async import(h: Harness, by: number, raw: unknown) {
    this.requireHuman(h, by);
    const input = z.object({ position: identifier, name: identifier, handle: identifier, account: identifier,
      id: nativeId, profile: z.string().regex(/^[a-f0-9]{64}$/), cwd: z.string().min(1).max(1024), launch: z.enum(['original', 'home']), confirmed: z.literal(true),
      memories: z.object({ scope: z.string().min(1).max(120), keys: z.array(z.string().max(80)).max(500) }).optional() }).safeParse(raw);
    if (!input.success) throw new HarnessError('Choose a session, confirm its working folder and enter a worker name.');
    const p = input.data;
    if (nativeSessionProfile(h.account(p.account)) !== p.profile) throw new HarnessError(IMPORT_PROFILE_CHANGED);
    const { account, rows } = await this.select(h, by, p.account, p.id);
    const row = rows.find(r => r.id === p.id);
    if (!row || row.cwd !== p.cwd || row.launch !== p.launch) throw new HarnessError('The source session or working folder changed. Reload the list before importing.');
    if (row.profile !== p.profile) throw new HarnessError(IMPORT_PROFILE_CHANGED);
    // Memories come from the verified listed folder. Check the scope and read them before forking, so a refusal stops the import.
    let memories: { scope: string; keys: string[]; read: ReturnType<typeof readClaudeMemories> } | undefined;
    if (p.memories) {
      if (account.provider !== 'claude') throw new HarnessError('Only Claude sessions have project memories to import.');
      if (!this.memoryScopes(h, p.position).some(s => s.scope === p.memories!.scope)) throw new HarnessError('Choose where to put the memories.');
      this.memoryTarget(h, by, p.memories.scope);
      const folder = claudeFolderFor(nativeProfileDir(account), row.cwd);
      if (!folder) throw new HarnessError('The session folder has no Claude memories any more. Reload the list before importing.');
      memories = { ...p.memories, read: readClaudeMemories(nativeProfileDir(account), folder) };
    }
    const cwd = row.launch === 'original' ? row.cwd : null;
    const key = `${account.provider}/${p.id}`;
    // A Serve schedules all its companies. Reserve the source across them while the local fork is in flight.
    if (this.importing.has(key)) throw new HarnessError('This session is already being imported.');
    this.importing.add(key);
    let spool: string | undefined;
    try {
      // Gemini replay needs the Host's ACP turn path until the runtime can capture it during a local fork.
      const fork = account.provider === 'gemini' ? undefined : await this.fork(h, account, row, cwd);
      // Resolve the fork's saved history before the import transaction, since compressed generations decode asynchronously.
      let split;
      if (fork && account.provider === 'codex') {
        spool = mkdtempSync(join(tmpdir(), 'headcount-codex-import-'));
        try { split = await recordsFor(h.context).codexForkImport(fork.profileDir, fork.id, fork.path, p.id, spool); }
        catch (error) { throw error instanceof CodexForkHistoryError ? new HarnessError(error.message) : error; }
      }
      const imported = h.importWorker({ by, position: p.position, name: p.name, handle: p.handle, account: p.account,
        model: row.model, effort: row.effort, source: p.id, profile: row.profile, cwd, fork: fork && { ...fork, split } });
      if (!memories) return imported;
      const scope = memories.scope === 'worker' ? imported.worker : memories.scope;
      try { return { ...imported, memories: applyMemories(h, h.staff(by), scope, memories.read, memories.keys) }; }
      catch (error) {
        // The worker exists now. Report the memory failure so the manager can retry from Project Settings.
        return { ...imported, memories: { scope, error: error instanceof Error ? error.message : 'Memory import failed.' } };
      }
    } finally {
      this.importing.delete(key);
      // A leftover temporary copy must not change the import's outcome, which may already be committed.
      if (spool) {
        try { this.removeSpool(spool); }
        catch (error) { console.error(`[import] Could not remove decoded Codex history at ${spool}:`, error); }
      }
    }
  }

  /** Remove the decoded copies of compressed Codex history made for one import. */
  protected removeSpool(path: string) {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  }

  private async fork(h: Harness, account: Account, row: ExternalSession, cwd: string | null) {
    const env = workerEnv(envFor(h, account), h.context.homesDir);
    try {
      if (account.provider === 'claude') {
        const id = await forkClaudeSession(env, row.id, cwd!);
        return { id, profileDir: env.CLAUDE_CONFIG_DIR };
      }

      const srv = new CodexServer({ env });
      try {
        await srv.init();
        const result = await srv.request<{ thread: { id: string; path?: string | null }; model?: string;
          reasoningEffort?: string | null }>('thread/fork', {
          threadId: row.id, cwd: cwd ?? tmpdir(), model: row.model ?? undefined,
          approvalPolicy: 'never', sandbox: 'read-only', excludeTurns: true,
        }, 15_000);
        const id = nativeId.parse(result.thread.id);
        if (id === row.id) throw new Error('Codex did not create a distinct fork.');
        // Also handles clients that omit the path in the fork response. The first turn resumes with the real launch cwd.
        const path = result.thread.path ?? undefined;
        const effort = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']).safeParse(result.reasoningEffort).data;
        return { id, path, profileDir: env.CODEX_HOME, model: boundedString(result.model, 160) || undefined, effort };
      } finally { srv.kill(); }
    } catch {
      throw new HarnessError(`Could not fork the selected ${PROVIDER_LABEL[account.provider]} session locally. Check the runtime installation and source session.`);
    }
  }
}
