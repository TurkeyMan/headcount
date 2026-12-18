// T-219: every database the normal web app serves is a company with its own DB-owned record (T-218).
// Headcount (the Serve database) is borrowed: its Harness, Host and close belong to the CLI.
// Secondary companies are owned here: validated before any open, closed by the web lifecycle,
// and fenced so no request can queue, wake, restart or probe a runtime for them (T-92 boundary). When this Serve schedules a
// company, the web uses that company's scheduling handle for it instead and allows its runtime actions (SCHEDULED_TOOLS).
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { DB } from './db.ts';
import { Harness, HarnessError } from './harness.ts';
import { CompanyContext, companyRootKey } from './company.ts';
import { CompanyRegistry } from './company-registry.ts';
import { checkCompany, readCompany, type CompanyRecord } from './company-registration.ts';
import { readStartupConfig } from './startup-config.ts';

export type WebCompany = Readonly<{ id: string; name: string; primary: boolean; h: Harness; operator: string }>;
export type WebCompanies = Readonly<{ list: readonly WebCompany[]; get(id: string): WebCompany | undefined; close(): void }>;

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const handle = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);
const configSchema = z.strictObject({
  version: z.literal(2), revision: id,
  // Headcount first; its entry names the Serve home and operator so every company passes the same checks.
  companies: z.array(z.strictObject({ id, home: z.string().min(1), operator: handle })).min(1),
});
export type WebCompanyConfig = z.infer<typeof configSchema>;

const fileIdentity = (path: string) => {
  const canonical = realpathSync.native(path), stat = statSync(path);
  if (!stat.isFile() || companyRootKey(canonical) !== companyRootKey(path)) throw new HarnessError('Company database must be a canonical existing file');
  return { path: companyRootKey(canonical), identity: `${stat.dev}:${stat.ino}` };
};

/** The DB record (T-218) must name exactly the registered company: same ID and canonical home. Failing either refuses the mount.
 *  read() is checkCompany (read-only preflight before a handle exists) or readCompany on an open handle. */
function verifiedRecord(read: () => CompanyRecord | null, context: CompanyContext, expectedId: string): CompanyRecord {
  let record: CompanyRecord | null;
  try { record = read(); } catch (error) { throw new HarnessError(`Company ${expectedId} record check failed: ${(error as Error).message}`); }
  if (!record) throw new HarnessError(`Company ${expectedId} has no company record; register it first`);
  if (record.id !== expectedId || record.id !== context.id) throw new HarnessError(`Company ${expectedId} record names a different company`);
  if (companyRootKey(record.home) !== companyRootKey(context.home)) throw new HarnessError(`Company ${expectedId} record names a different home`);
  if (typeof record.name !== 'string' || !record.name.trim()) throw new HarnessError(`Company ${expectedId} record has no name`);
  return record;
}
const activeHuman = (h: Harness, operator: string, company: string) => {
  let person;
  try { person = h.staff(operator); } catch { person = undefined; }
  if (!person || person.kind !== 'human' || person.status !== 'active') throw new HarnessError(`Company ${company} has no active local human @${operator}`);
  return person.handle;
};

/** Secondary companies have no Host. Any path that would create a session (directly or indirectly) fails and rolls back. */
export class FencedHarness extends Harness {
  /** Attachment files placed by the tool call in progress (see runSecondaryTool); null outside one. */
  private placed: string[] | null = null;
  // Every image write goes through post (conv_post directly, conv_open via openConversation). Record exactly the files
  // this call placed, from its own message's attachment rows, which are visible inside the still-open transaction.
  override post(...args: Parameters<Harness['post']>): number {
    const id = super.post(...args);
    if (this.placed) for (const row of this.db.all<{ path: string }>('SELECT path FROM attachments WHERE message_id=?', id)) this.placed.push(join(this.context.home, row.path));
    return id;
  }
  /** One secondary tool call: one SQLite transaction; if it fails, remove only the attachment files this call placed. */
  runTool<T>(fn: () => T): T {
    if (this.placed) throw new HarnessError('Nested secondary tool call');
    const placed: string[] = [];
    this.placed = placed;
    try { return this.db.tx(fn); } catch (error) {
      for (const file of placed) rmSync(file, { force: true });
      throw error;
    } finally { this.placed = null; }
  }
  override queuePrompt(): number { throw new HarnessError('Runtime work is unavailable for this company'); }
  override handOver(): { from: number; to: number } { throw new HarnessError('Runtime work is unavailable for this company'); }
  override requestLiveHandover(): string { throw new HarnessError('Runtime work is unavailable for this company'); }
  // The other direct session writes: pausing/resuming an agent (sessions.pause_now) and closing a session (occupied
  // position_delete, staff_retire). Both are refused by the action table; this is the second line behind it.
  override setPaused(): string { throw new HarnessError('Pausing or resuming agents is unavailable for this company'); }
  override closeSession(): never { throw new HarnessError('Runtime work is unavailable for this company'); }
  // T-237: deleting a worker removes session homes and runtime transcript files outside the company DB (runtime class, C-754).
  override deleteWorker(): never { throw new HarnessError('Deleting workers is unavailable for this company'); }
}

/**
 * Open the companies the web app serves.
 * - No config: Headcount alone when its database has a record; otherwise none (legacy app, no selector).
 * - Config: every entry, Headcount first, must have a matching record and active local operator before any secondary opens.
 */
export function openWebCompanies(primary: Harness, operator: string, config: unknown): WebCompanies {
  const owned: Harness[] = [];
  const close = () => {
    const errors: unknown[] = [];
    while (owned.length) { const h = owned.pop()!; try { h.db.raw.close(); } catch (error) { errors.push(error); } }
    if (errors.length) throw new AggregateError(errors, 'Company DB cleanup failed');
  };
  const done = (list: WebCompany[]): WebCompanies => {
    for (const company of list) company.h.setPeerCompanyHomes(list.filter(peer => peer !== company).map(peer => peer.h.context.home));
    const byId = new Map(list.map(c => [c.id, c]));
    return Object.freeze({ list: Object.freeze(list), get: (key: string) => byId.get(key), close });
  };
  // Headcount's handle is already open and borrowed: read its record through that handle.
  const primaryRecord = () => readCompany(primary.db);
  if (config === undefined) {
    // Before registration Serve keeps its legacy single-database app (no selector, no company routes).
    // An inconsistent record (e.g. a relocated home) also keeps Headcount on the legacy app, loudly, rather than stopping Serve;
    // with an explicit registry it refuses startup instead.
    let verified: CompanyRecord;
    try {
      if (primaryRecord() === null) return done([]);
      verified = verifiedRecord(primaryRecord, primary.context, primary.context.id);
    } catch (error) {
      console.error(`[web] company selector unavailable: ${(error as Error).message}`);
      return done([]);
    }
    return done([Object.freeze({ id: verified.id, name: verified.name, primary: true, h: primary, operator: activeHuman(primary, operator, verified.id) })]);
  }
  const parsed = configSchema.parse(config);
  const [first, ...rest] = parsed.companies;
  if (first.id !== primary.context.id || companyRootKey(first.home) !== companyRootKey(primary.context.home))
    throw new HarnessError('The first company must be the Serve database (its runtime company ID and home)');
  if (first.operator !== operator) throw new HarnessError('The Serve company operator must be the Serve operator');
  // Root overlap, alias, duplicate-ID and canonical-path checks for the whole set before any open.
  const registry = new CompanyRegistry(parsed.revision, parsed.companies.map(c => ({ id: c.id, label: c.id, home: c.home, enabled: true, principals: [c.operator] })));
  const contexts = [primary.context, ...rest.map(c => registry.authorize(c.id, c.operator).context)];
  const files = contexts.map(c => fileIdentity(c.dbPath));
  if (new Set(files.map(f => f.path)).size !== files.length || new Set(files.map(f => f.identity)).size !== files.length)
    throw new HarnessError('Company databases must be distinct');
  // Same record contract for every company, read-only, still before any secondary handle exists.
  const records = contexts.map((context, i) => verifiedRecord(i === 0 ? primaryRecord : () => checkCompany(context), context, parsed.companies[i].id));
  const list: WebCompany[] = [Object.freeze({ id: first.id, name: records[0].name, primary: true, h: primary, operator: activeHuman(primary, first.operator, first.id) })];
  try {
    for (const [i, entry] of rest.entries()) {
      const context = contexts[i + 1];
      const db = new DB(context);
      let h: Harness;
      try { h = new FencedHarness(db); } catch (error) { db.raw.close(); throw error; }
      owned.push(h);
      const opened = db.get<{ file: string }>("SELECT file FROM pragma_database_list WHERE name='main'")!;
      if (companyRootKey(realpathSync.native(opened.file)) !== files[i + 1].path || JSON.stringify(fileIdentity(context.dbPath)) !== JSON.stringify(files[i + 1]))
        throw new HarnessError(`Company ${entry.id} database identity changed during startup`);
      // The same record must still be there through the owned handle.
      const reread = verifiedRecord(() => readCompany(db), context, entry.id);
      if (JSON.stringify(reread) !== JSON.stringify(records[i + 1])) throw new HarnessError(`Company ${entry.id} record changed during startup`);
      list.push(Object.freeze({ id: entry.id, name: records[i + 1].name, primary: false, h, operator: activeHuman(h, entry.operator, entry.id) }));
    }
  } catch (error) { close(); throw error; }
  return done(list);
}

/** Resolve the operator's registry once at startup, before creating the web listener. */
export function openStartupWebCompanies(primary: Harness, operator: string, companyFlag?: string, startupConfig?: import('./startup-config.ts').StartupConfig): WebCompanies {
  if (companyFlag) {
    console.info('[web] company registry source: --companies');
    return openWebCompanies(primary, operator, JSON.parse(readFileSync(resolve(companyFlag), 'utf8')));
  }

  const configPath = primary.context.configPath;
  try {
    const config=startupConfig??readStartupConfig(configPath);
    if(config.error)throw config.error;
    const path: unknown = config.value.companyRegistryPath;
    if (path !== undefined) {
      if (typeof path !== 'string' || !path.trim()) throw new HarnessError('companyRegistryPath must be a nonempty path');
      const registry: unknown = JSON.parse(readFileSync(resolve(dirname(configPath), path), 'utf8'));
      const companies = openWebCompanies(primary, operator, registry);
      console.info('[web] company registry source: config.json companyRegistryPath');
      return companies;
    }
  } catch (error) {
    // A cleanup failure is not a safe Headcount-only startup.
    if (error instanceof AggregateError) throw error;
    const reason = error instanceof SyntaxError ? 'invalid JSON' : error instanceof Error ? error.message : 'cannot read registry';
    console.error(`[web] configured company registry unavailable: ${reason}; using Headcount only`);
    return openWebCompanies(primary, operator, undefined);
  }
  console.info('[web] company registry source: none (Headcount only)');
  return openWebCompanies(primary, operator, undefined);
}

// ── Secondary action table ──
// Headcount keeps every route and tool unchanged. A secondary company may only use operations classified here;
// anything else, including tools added later, is refused with 403 before its handler runs.
// read: no writes. record: writes rows/files in that company's own DB/home only; no session, wake, restart or probe.
export type ActionClass = 'read' | 'record';
type Rule = ActionClass | { class: ActionClass; allow: (args: any) => boolean; note: string };

export const SECONDARY_ROUTES: Readonly<Record<string, ActionClass>> = Object.freeze({
  'GET /api/company-guidance': 'read', 'GET /api/review-criteria': 'read',
  'GET /api/projects': 'read',
  'GET /api/project/:slug/workdirs': 'read', 'POST /api/project/:slug/workdirs': 'record',
  'GET /api/staff/:handle/workdirs': 'read', 'POST /api/staff/:handle/workdirs': 'record',
  'GET /api/session/:id/workdirs': 'read', 'POST /api/session/:id/workdirs': 'record',
  'GET /api/staff/:handle/activity': 'read', 'GET /api/settings': 'read', 'GET /api/model-options': 'read', 'GET /api/state': 'read',
  'GET /api/staff/:handle': 'read', 'GET /api/staff/:handle/progress': 'read', 'GET /api/session/:id': 'read',
  'GET /api/session/:id/log': 'read', 'GET /api/session/:id/record': 'read', 'GET /api/conversation-page': 'read',
  'GET /api/conversations': 'read', 'GET /api/conversation/:id': 'read', 'GET /api/positions': 'read',
  'POST /api/positions/:slug/workdirs': 'record', 'GET /api/graveyard': 'read', 'GET /api/stoppages': 'read',
  'GET /api/ticket/:id': 'read', 'GET /api/tickets/:id/reviews/:round/report': 'read', 'GET /api/tickets': 'read', 'GET /api/ref-labels': 'read',
  'GET /api/memory': 'read', 'GET /api/accounts': 'read', 'GET /api/usage-history': 'read', 'GET /api/accounts/:name/history': 'read', 'GET /api/burn': 'read',
  'GET /api/command-result/:id/:file': 'read', 'GET /api/attachment/:id': 'read', 'GET /api/inbox': 'read',
  'POST /api/inbox/read': 'record', 'POST /api/tool/:name': 'record',
  // Not listed, so refused: POST /api/accounts/refresh (provider probe).
});

export const SECONDARY_TOOLS: Readonly<Record<string, Rule>> = Object.freeze({
  account_list: 'read', attachment_view: 'read', command_result_view: 'read', conv_list: 'read', conv_read: 'read',
  decision_get: 'read', decision_list: 'read', events_recent: 'read', kb_history: 'read', kb_read: 'read', knowledge_query: 'read',
  org_chart: 'read', project_list: 'read', project_status: 'read', record_read: 'read', review_get: 'read', search: 'read',
  sessions_list: 'read', sessions_summary: 'read', staff_list: 'read', stoppages: 'read', subscriptions: 'read',
  tags_list: 'read', template_list: 'read', ticket_get: 'read', ticket_list: 'read', vault_search: 'read', who_knows: 'read',
  whoami: 'read', context_get: 'read',
  ask_assistance: 'record', ask_decision: 'record', broadcast_wake: 'record', code_ref_add: 'record', code_ref_remove: 'record',
  code_ref_update: 'record', context_delete: 'record', context_set: 'record', conv_conclude: 'record', conv_edit: 'record',
  conv_invite: 'record', conv_open: 'record', conv_post: 'record', decision_answer: 'record', decision_revise: 'record', decision_withdraw: 'record',
  escalate: 'record', expertise_set: 'record', issue_file: 'record', item_add: 'record', item_set: 'record',
  kb_archive: 'record', kb_write: 'record', link_add: 'record', milestone_set: 'record',
  project_define: 'record', rest_note: 'record', review_submit: 'record', seat_assign: 'record',
  staff_set: 'record', startup_guidance_set: 'record', status_update: 'record', subscribe: 'record',
  unsubscribe: 'record', template_define: 'record', ticket_create: 'record', ticket_note: 'record', ticket_update: 'record', ticket_sign_off: 'record',
  // Argument-dependent rules: anything outside the allowed arguments is refused like an unclassified tool.
  inbox: { class: 'record' as const, allow: () => true, note: 'read; mark_read=true writes read flags on the operator own notices' },
  broadcast_notice: { class: 'record' as const, allow: a => a?.delivery === undefined || a.delivery === 'next_turn', note: 'delivery omitted or next_turn only; wake_related_idle and wake_all_idle refused' },
  position_define: { class: 'record' as const, allow: a => a?.codex_sandbox === undefined, note: 'Shell access is configured only on primary Serve' },
  // Tools here run without Shell access (shellAccess: false), so a clone resets it, as position_define may not set it.
  position_clone: 'record',
  position_delete: { class: 'record' as const, allow: a => !a?.expected_occupants?.length, note: 'vacant roles only; retiring occupants can close a session (T-183), so it is refused' },
  staff_hire: { class: 'record' as const, allow: a => a?.kind === 'human', note: 'humans only; agents are runtime staff' },
  // Not listed, so refused unless this Serve schedules the company (SCHEDULED_TOOLS): staff_pause (writes sessions.pause_now on a live session); staff_retire (closes a session, T-236); staff_delete (removes homes and runtime files, T-237); staff_handover (queues a session, T-238); worker_spawn, session_input/switch/interrupt/effort/handover/end, handover_give, review_request (queue sessions; reads PR heads through gh);
  // review_rebase (reads PR heads through the host gh identity; T-219 secondaries have no runtime for GitHub actions);
  // pr_policy_set (T-247 rebase nudge limit; only a company's own host acts on it, so secondaries have nothing to configure);
  // Forge account and project repository administration is primary-company only; neither its routes nor tools are listed here.
  // host_restart; account_define/delete (provider config); land_* (Headcount host git); startup_homes_backfill,
  // record_command, vault_store, vault_fetch (files outside the company DB); finalisation_* (unclassified).
});

/**
 * Runtime actions on a secondary company that this Serve actually schedules (it runs that company's Host). Each acts only on
 * that company's own staff, sessions and pause, which its own Host carries out. These tools are allowed there in full,
 * including the arguments the record rules above refuse (agent hires, wake deliveries, deleting an occupied role).
 * Everything else keeps the record boundary: restarts, landings, reviews, forge, account administration, Shell access,
 * usage probes and the vault stay with the Serve company.
 */
export const SCHEDULED_TOOLS: ReadonlySet<string> = new Set([
  'staff_hire', 'worker_spawn', 'staff_pause', 'staff_retire', 'staff_delete', 'staff_handover', 'handover_give',
  'session_input', 'session_switch', 'session_interrupt', 'session_effort', 'session_handover', 'session_end',
  'position_delete', 'broadcast_notice', 'host_pause',
]);

const SCHEDULED_ROUTES = new Set([
  'GET /api/session-import/accounts', 'GET /api/session-import/list', 'POST /api/session-import',
]);

/**
 * Whether a secondary company may run this route (route key as in SECONDARY_ROUTES) and, for tools, this tool with these args.
 * scheduled: this Serve runs the company's Host, so the runtime actions in SCHEDULED_TOOLS and SCHEDULED_ROUTES are allowed too.
 */
export function secondaryAllows(routeKey: string, tool?: string, args?: unknown, scheduled = false): boolean {
  if (SCHEDULED_ROUTES.has(routeKey)) return scheduled;
  if (!Object.hasOwn(SECONDARY_ROUTES, routeKey)) return false;
  if (routeKey !== 'POST /api/tool/:name') return true;
  if (tool && scheduled && SCHEDULED_TOOLS.has(tool)) return true;
  if (!tool || !Object.hasOwn(SECONDARY_TOOLS, tool)) return false;
  const rule = SECONDARY_TOOLS[tool];
  return typeof rule === 'string' || rule.allow(args);
}
