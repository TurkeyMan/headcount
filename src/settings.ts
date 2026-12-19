// Read-only inventory, not an override registry. No storage, mutation or provider calls.
import { IMAGE_MAX_BYTES, IMAGES_PER_MESSAGE, MAX_AGENT_CHAT, AGENT_BURST, AGENT_BURST_MINUTES,
  MENTION_CONTEXT, MENTION_CONTEXT_CHARS, REVIEW_CAPACITY, REVIEW_POOL, NUDGE_IDLE_MS } from './harness.ts';
import { CLOCK_SCAN_MS, CLOCK_DAY_MS, DECISION_REMINDER_MS } from './clock.ts';
import { RECORD_DORMANT_MS } from './records.ts';
import { CODEX_RATE_VERSION, CODEX_RATES } from './codex-cost.ts';
import { WORKER_USAGE_MAX_AGE_MS, WEEKLY_TARGET_RAMP_HOURS, WEEKLY_TARGET_FINAL_HOURS } from './worker-selection.ts';

/** Shared with Host so displayed defaults cannot drift from constructor defaults. */
export const HOST_DEFAULTS = Object.freeze({ maxConcurrent: 4, pollMs: 1500, debounceMs: 2000, batchMs: 5 * 60_000,
  usageEveryMs: 10 * 60_000, idleSweepMs: 24 * 3_600_000, nudgeIdleMs: NUDGE_IDLE_MS, nudgeEveryMs: 60_000 });
export type HostValues = { -readonly [K in keyof typeof HOST_DEFAULTS]: number };
export type HostObservation = { values: HostValues; sources: Record<keyof HostValues, string>;
  home: string; environment: Record<string, string>; observed_at: string;
  sandbox: string; sharedWorkdirCount: number; coordinated: boolean };
type Value = string | number;
export type SettingRow = { key: string; group: string; description: string; default: Value;
  observed: Value | null; source: string; scope: string; applies: string; reference: string };

const hostDescriptions: Record<keyof HostValues, string> = {
  maxConcurrent: 'Maximum simultaneous active turns in this host. A second home must not multiply machine capacity.',
  pollMs: 'Scheduler tick interval (ms)', debounceMs: 'Notice settling delay (ms)',
  batchMs: 'Maximum batching interval from the oldest pending notice (ms)',
  usageEveryMs: 'Account usage polling interval (ms)', idleSweepMs: 'Idle temporary-worker retirement age (ms)',
  nudgeIdleMs: 'Idle worker nudge threshold (ms)', nudgeEveryMs: 'Idle nudge scan interval (ms)',
};
const environmentDefaults: Record<string, string> = {
  HARNESS_MODEL: 'Runtime/account model default', HARNESS_CODEX_MODEL: 'Runtime/account model default',
  HARNESS_ACCOUNT: 'First registered Claude default sign-in, else none',
  HARNESS_CODEX_BIN: 'Discover Codex on PATH (cached after first resolution)',
  HARNESS_CODEX_WINDOWS_SANDBOX: 'unelevated (Windows only)',
  HARNESS_CODEX_NETWORK: 'Enabled unless exact value off (read once at host module load); the ceiling: a role can turn network off, never on past this',
  HARNESS_CODEX_SANDBOX: 'confined (workspace-write); full is explicit operator opt-in',
  HARNESS_WORKER_WORKDIRS: '[] (operator shared write roots; values withheld)',
  HARNESS_SERVE_HOME: 'Falls back to HARNESS_HOME (or the default data directory)',
  HARNESS_FOLLOW_GITHUB: 'Disabled unless 1; serve preflight required',
  HARNESS_LAND_SOURCE: 'Unset (no landing source)',
  HARNESS_LAND_SYNC_GITHUB: 'Disabled unless 1; incompatible with follower mode',
  HARNESS_GITHUB_CI_WORKFLOW_BLOB: 'Unset (follower has no pinned workflow blob)',
  HARNESS_PR_LIFECYCLE: 'On unless exact value off: host marks reviewed PRs ready/draft and nudges rebases (T-247)',
};
/** Presence only: environment values can contain credentials or private command arguments. */
export function observeHostEnvironment(): Record<string, string> {
  return Object.fromEntries(Object.keys(environmentDefaults).map(k => [k, process.env[k] === undefined ? 'Unset' : 'Set (value withheld)']));
}

export function settingsView(input: { home: string; host?: HostObservation; port: number; portSource: string; me: string; companyOnly?: boolean }) {
  // A callback for another home's Host is not evidence for this web server's company.
  input = { ...input, host: input.host?.home === input.home ? input.host : undefined };
  const rows: SettingRow[] = [];
  for (const key of Object.keys(HOST_DEFAULTS) as (keyof HostValues)[]) rows.push({ key, group: 'Host options',
    description: hostDescriptions[key], default: HOST_DEFAULTS[key], observed: input.host?.values[key] ?? null,
    source: input.host?.sources[key] ?? 'Unknown: this web server has no in-process host observation',
    scope: 'Host process / current home', applies: 'Constructor option; recreate host to change', reference: 'src/host.ts: Host constructor; src/settings.ts: HOST_DEFAULTS' });
  for (const [key, fallback] of Object.entries(environmentDefaults).filter(([key]) => !input.companyOnly ||
    !/^HARNESS_(SERVE_HOME|LAND_|FOLLOW_|GITHUB_|PR_LIFECYCLE)/.test(key))) rows.push({ key, group: 'Host environment',
    description: key.includes('MODEL') ? 'Model fallback after session/person/role choices; see each member for resolved model' : 'Host runtime input',
    default: fallback, observed: input.host?.environment[key] ?? null,
    source: input.host ? 'Observed presence in host process environment; value withheld' : 'Unknown: web environment does not establish daemon environment',
    scope: 'Host process', applies: key === 'HARNESS_CODEX_NETWORK' ? 'Module-load environment; restart process to change; no UI edits'
      : ['HARNESS_CODEX_SANDBOX', 'HARNESS_WORKER_WORKDIRS'].includes(key) ? 'Host constructor environment; recreate Host to change; no UI edits'
      : /^HARNESS_(SERVE_HOME|LAND_|FOLLOW_|GITHUB_|PR_LIFECYCLE)/.test(key) ? 'CLI startup/preflight environment; restart serve to change; no UI edits'
      : key === 'HARNESS_CODEX_BIN' ? 'Discovery cached after first resolution; restart process to change'
      : 'Fallback read when runtime/account is resolved; assigned session choices take precedence',
    reference: key === 'HARNESS_ACCOUNT' ? 'src/harness.ts: defaultAccount'
      : key === 'HARNESS_CODEX_BIN' ? 'src/accounts.ts: codexCommand'
      : /^HARNESS_(SERVE_HOME|LAND_|FOLLOW_|GITHUB_|PR_LIFECYCLE)/.test(key) ? 'src/cli.ts: serve preflight'
      : key === 'HARNESS_WORKER_WORKDIRS' ? 'src/worker-workdirs.ts; src/host.ts: constructor'
      : key === 'HARNESS_CODEX_SANDBOX' ? 'src/codex-sandbox.ts; src/host.ts: constructor'
      : 'src/host.ts: runClaude / runCodex; src/harness.ts: explainRuntime' });
  const fixed = (group: string, key: string, value: Value, description: string, reference: string) => rows.push({
    key, group, description, default: value, observed: null, source: 'Source-defined policy in this build; running daemon value not observed',
    scope: 'Code policy / current home', applies: 'Code change and process restart; no config override exists', reference });
  const entries: [string, Value, string][] = [
    ['idleSweepEveryMs', 600000, 'Idle retirement scan interval (ms)'],
    ['heartbeatEveryMs', 4000, 'Heartbeat minimum spacing (ms; checked per tick)'],
    ['limitFallbackMs', 900000, 'Account hold when reset time is unavailable (ms)'],
    ['usageSoonMs', 60000, 'Earlier usage check after limit feedback (ms)'],
    ['turnErrorRetries', 1, 'One automatic retry of a retryable turn error'],
    ['homeCleanupAttempts', 41, 'Deferred home removal attempts before leaving it in place'],
    ['homeRemovalMaxRetries', 5, 'Filesystem removal retries per deferred home cleanup attempt'],
    ['homeRemovalRetryDelayMs', 200, 'Filesystem removal retry delay (ms)'],
    ['usageResetThresholdPct', 99, 'Choose windows at or above this usage percent when replacing a provisional account hold reset'],
    ['startupContextLimits', '3 people / 2 reasons per person', 'Starting-point context on a new ticket session'],
    ['codexInterruptGraceMs', 1500, 'Interrupt grace before killing Codex (ms)'],
    ['codexExitWaitMs', 5000, 'Wait for Codex exit before directory cleanup (ms)'],
    ['codexSteerTimeoutMs', 15000, 'Codex steer request timeout (ms)'],
    ['lifetimeTurnCap', 'None', 'Lifetime turn cap removed by T-54; no maxTurnsPerSession option'],
    ['automaticCacheWarming', 'Not implemented', 'Idle nudge serves work management; it is not cache warming'],
    ['localUsageCap', 'Not implemented', 'Provider quota/holds are observed; no local dollar/token budget setting exists'],
    ['claudePermissionMode', 'default', 'Claude SDK permission mode with host canUseTool policy'],
    ['claudeSettingSources', '[]', 'Explicit Claude filesystem settings sources disabled'],
    ['codexApprovalPolicy', 'never', 'Codex thread approval policy'],
    ['codexMcpStartupTimeoutSeconds', 60, 'Harness MCP child startup timeout (seconds)'],
  ];
  for (const [k, v, d] of entries) fixed('Host policies', k, v, d, 'src/host.ts');
  rows.push({ key: 'codexSandbox', group: 'Host options', default: 'confined (workspace-write)',
    observed: input.host?.sandbox ?? null, source: input.host ? 'Resolved Host codexSandbox constructor option/environment' : 'Unknown: no matching in-process Host',
    description: 'confined uses workspace-write; full uses danger-full-access. Read-only observation grants no access.',
    scope: 'Host process', applies: 'Constructor; recreate Host to change', reference: 'src/host.ts; src/codex-sandbox.ts' });
  rows.push({ key: 'operatorSharedWorkdirCount', group: 'Host options', default: 0,
    observed: input.host?.sharedWorkdirCount ?? null, source: input.host ? 'Resolved Host sharedWorkdirs (paths withheld)' : 'Unknown: no matching in-process Host',
    description: 'Number of operator shared roots, excluding per-role/ticket roots. See role/member views for grants.',
    scope: 'Host process', applies: 'Constructor; recreate Host to change', reference: 'src/host.ts; src/worker-workdirs.ts' });
  for (const [k, v, d, ref] of [
    ['shutdownGraceMs', 500, 'Default/CLI graceful shutdown wait (ms)', 'src/host.ts: stop; src/cli.ts: shutdown'],
    ['shutdownTimeoutMs', 20000, 'Default/CLI bounded shutdown timeout (ms)', 'src/host.ts: stop; src/cli.ts: shutdown'],
    ['outageBackoffMs', '60000, 300000, 900000', 'Runtime outage retry backoff schedule (ms)', 'src/host.ts: OUTAGE_BACKOFF'],
    ['outageJitterMs', '0–10000 (stable per session)', 'Stable jitter added to outage backoff', 'src/host.ts: outageDelay'],
    ['workerUsageMaxAgeMs', WORKER_USAGE_MAX_AGE_MS, 'Maximum age of known worker quota observations (ms)', 'src/worker-selection.ts: WORKER_USAGE_MAX_AGE_MS'],
    ['workerWeeklyTargetRampHours', WEEKLY_TARGET_RAMP_HOURS, 'Hours before reset when the weekly target starts rising from 80%', 'src/worker-selection.ts: WEEKLY_TARGET_RAMP_HOURS'],
    ['workerWeeklyTargetFinalHours', WEEKLY_TARGET_FINAL_HOURS, 'Hours before reset when the weekly target reaches 90% and starts rising toward 100%', 'src/worker-selection.ts: WEEKLY_TARGET_FINAL_HOURS'],
    ['workerPaceElapsedFloorHours', 1, 'Elapsed-cycle floor in weekly pace ranking', 'src/worker-selection.ts: selectWorker'],
    ['workerWorkdirLimit', 64, 'Maximum configured shared workdir entries', 'src/worker-workdirs.ts: sharedWorkerWorkdirs'],
    ['chatTicketRefBudgetChars', 1000000, 'Maximum chat text scanned for readable ticket references', 'src/web.ts: chatTicketRefs'],
    ['chatTicketRefMax', 256, 'Maximum ticket references expanded per response', 'src/web.ts: chatTicketRefs'],
    ['coordinatedAdmission', 'Explicit injected policy, no universal default', 'Global/sign-in/company admission policy is separate from the seven Host options; this page creates no overrides', 'src/admission.ts; src/provider-entry.ts'],
  ] as [string, Value, string, string][]) fixed('Current host and worker policies', k, v, d, ref);
  for (const [k, v, d, reference] of [
    ['recordCompressionStartupMs', 300000, 'Delay first record compression scan after host startup (ms)', 'src/host.ts: compressDue'],
    ['recordCompressionEveryMs', 3600000, 'Record compression scan interval (ms)', 'src/host.ts: compressRecords'],
    ['RECORD_DORMANT_MS', RECORD_DORMANT_MS, 'Record inactivity before compression eligibility (ms)', 'src/records.ts: RECORD_DORMANT_MS'],
    ['recordZstdLevel', 6, 'Record compression level', 'src/records.ts: compressRecord'],
    ['recordZstdWindowLog', 27, 'Record compression window log', 'src/records.ts: compressRecord'],
    ['recordZstdLongDistance', 1, 'Record compression long-distance matching flag', 'src/records.ts: compressRecord'],
    ['recordResultChars', 12000, 'History result character cap when translated', 'src/records.ts: RESULT_CAP'],
    ['recordCallInputChars', 4000, 'History tool-call input character cap when translated', 'src/records.ts: dialogue'],
    ['recordReadWidth', 1500, 'Default record_read output width (characters)', 'src/records.ts: renderHistory'],
    ['recordReadLimit', 40, 'Default record_read page size', 'src/records.ts: renderHistory'],
    ['codexInjectBatch', 100, 'Maximum items per history injection request', 'src/host.ts: runCodex inject'],
    ['codexInjectTimeoutMs', 60000, 'History injection request timeout (ms)', 'src/host.ts: runCodex inject'],
    ['workerProgressDedupeMs', 60000, 'Suppress identical worker progress within this interval (ms)', 'src/harness.ts: progress'],
    ['modelPickerLookbackDays', 7, 'Recent ledger model-use ranking lookback (days)', 'src/model-options.ts: modelOptions'],
    ['webSessionRecordTail', 400, 'Default session record history tail count', 'src/web.ts: session record route'],
    ['codexEstimateRateVersion', CODEX_RATE_VERSION, 'Pinned hypothetical API-equivalent estimate version; not current prices, billed cost or quota', 'src/codex-cost.ts: CODEX_RATE_VERSION'],
    ['codexEstimateRates', JSON.stringify(CODEX_RATES), 'Source-defined USD/million input,cached-input,output estimate table; no price verification or edit control', 'src/codex-cost.ts: CODEX_RATES'],
  ] as [string, Value, string, string][]) fixed('Landed baseline policies', k, v, d, reference);
  for (const [k, v, d] of [
    ['CLOCK_SCAN_MS', CLOCK_SCAN_MS, 'Clock alert scan cadence (ms)'],
    ['CLOCK_DAY_MS', CLOCK_DAY_MS, 'Stalled ticket age and daily reminder repeat (ms)'],
    ['DECISION_REMINDER_MS', DECISION_REMINDER_MS, 'Unanswered decision reminder delay (ms)'],
  ] as [string, Value, string][]) fixed('Clock alerts', k, v, d, 'src/clock.ts');
  for (const [k, v, d] of [
    ['IMAGE_MAX_BYTES', IMAGE_MAX_BYTES, 'Bytes per image'], ['IMAGES_PER_MESSAGE', IMAGES_PER_MESSAGE, 'Images per message'],
    ['LINE', 160, 'Terse line character limit'], ['LOG_LINE', 240, 'Ticket log character limit'], ['KB_MAX', 8000, 'KB body character limit'],
    ['CTX_MAX', 32768, 'Memory body character limit'], ['contextSummaryChars', 160, 'Memory index summary character limit'], ['LABEL_MAX', 24, 'Ticket label character limit'],
    ['slugLength', 60, 'Generated slug character limit'], ['imageNameLength', 80, 'Image marker filename character limit'],
    ['REVIEW_POOL', REVIEW_POOL, 'Default reviewer role'], ['REVIEW_CAPACITY', REVIEW_CAPACITY, 'Open reviews per reviewer before another reviewer is hired'],
    ['MAX_AGENT_CHAT', MAX_AGENT_CHAT, 'Agent-only group membership limit'], ['AGENT_BURST', AGENT_BURST, 'Agent messages before burst limit'],
    ['AGENT_BURST_MINUTES', AGENT_BURST_MINUTES, 'Burst window (minutes)'],
    ['MENTION_CONTEXT', MENTION_CONTEXT, 'Messages preceding an outsider mention'], ['MENTION_CONTEXT_CHARS', MENTION_CONTEXT_CHARS, 'Mention context character budget'],
    ['requestContextChars', 2500, 'Decision context / assistance instructions character limit'],
    ['requestWorkingOnChars', 300, 'Working-on character limit (minimum 15)'], ['decisionOptionChars', 300, 'Decision option character limit'],
    ['assistanceOutcomeChars', 120, 'Assistance outcome character limit'], ['decisionAnswerChars', 600, 'Decision answer character limit'],
    ['managerWalkHops', 20, 'Maximum vacant manager-chain traversal'],
    ['contextKeyChars', 60, 'Context note key character limit'],
    ['decisionOptions', '2–4', 'Decision option count'], ['assistanceOutcomes', '1–4', 'Assistance outcomes (default: I did it)'],
    ['labelWordLimit', 3, 'Actual validator allows at most three words despite two-word guidance'],
  ] as [string, Value, string][]) fixed('Domain limits', k, v, d, 'src/harness.ts');
  for (const [k, v, d] of [
    ['inboxLimit', 50, 'Default inbox result count'], ['eventsLimit', '30 default / 200 maximum', 'Recent events result count'],
    ['conversationReadLimit', '40 default / 200 maximum', 'Conversation message result count'],
    ['conversationListLimit', 30, 'Default conversation list count'], ['searchLimit', 8, 'Default search count'],
    ['whoKnowsLimit', 5, 'Default people returned'], ['whoKnowsArticles', 6, 'Expertise lookup article candidates'],
    ['whoKnowsTickets', 12, 'Expertise lookup ticket candidates'], ['requestsLimit', 50, 'Open/answered request list maximum'],
    ['whoKnowsSummaryLimits', '4 articles / 4 past tickets / 4 reasons per person', 'Expertise lookup summary limits'],
    ['ticketListLimit', 50, 'Default ticket list count'], ['ticketLogLimit', 8, 'Default ticket log count'],
    ['sessionListLimit', 30, 'Default session list count'], ['graveyardLimit', 200, 'Default retired worker list count'],
    ['vaultSearchLimit', 20, 'Default vault search count'],
  ] as [string, Value, string][]) fixed('Query defaults', k, v, d, 'src/harness.ts: corresponding read/list methods');
  for (const [k, v, d, ref] of [
    ['codexRpcTimeoutMs', 60000, 'Default Codex RPC timeout (ms)', 'src/accounts.ts: CodexServer.request'],
    ['claudeUsageTimeoutMs', 45000, 'Claude usage probe timeout (ms)', 'src/accounts.ts: claudeUsage'],
    ['usageRetentionDays', 30, 'Usage sample retention; keep latest baseline; resets never pruned', 'src/usage.ts: recordUsage'],
    ['usageDropPoints', 1, 'Minimum percentage-point decrease counted as reset', 'src/usage.ts: recordUsage'],
    ['usageResetCoalesceMs', 1800000, 'Coalesce separately reported reset halves (ms)', 'src/usage.ts: recordUsage'],
    ['usageResetToleranceMs', 60000, 'Reset schedule/timing tolerance (ms)', 'src/usage.ts: recordUsage'],
    ['usageScheduleShiftMs', 'max(60000, reported window duration / 2)', 'Minimum reset schedule movement (ms)', 'src/usage.ts: recordUsage'],
    ['usageHistoryLimit', 100, 'Maximum returned reset history rows per window', 'src/usage.ts: usageHistory'],
    ['sqliteBusyTimeoutMs', 5000, 'SQLite busy timeout (ms)', 'src/db.ts: DB constructor'],
    ['webDeepSleepMs', 1800000, 'Stopped to sleeping display threshold (ms)', 'src/web.ts: DEEP_SLEEP_MS'],
    ['webHeartbeatFreshMs', 15000, 'Heartbeat freshness for host banner (ms)', 'src/web.ts: hostAlive'],
    ['webBodyChars', 2000000, 'Normal request body character limit', 'src/web.ts: readBody'],
    ['webImageBodyChars', 30000000, 'Conversation image request body character limit', 'src/web.ts: readBody'],
    ['uiRefreshMs', 3000, 'Sidebar refresh interval (ms)', 'web client index.html'],
    ['uiViewRefreshMs', 2500, 'Default view/chat refresh interval (ms)', 'web client index.html'],
    ['webConversationListLimit', 100, 'Web conversation list count', 'src/web.ts: routes'],
    ['webRecordLimit', 200, 'Web ticket list, ticket log and conversation message counts', 'src/web.ts: routes'],
    ['webStaffSessionLimit', 12, 'Recent sessions per member', 'src/web.ts: staff route'],
    ['webSessionLogTail', 300, 'Default session log tail entries', 'src/web.ts: session log route'],
    ['uiSessionLogTail', 400, 'Session log entries requested by browser', 'web client index.html: Session load'],
    ['uiStoppageRefreshMs', 5000, 'Stoppages view refresh interval (ms)', 'web client index.html: viewStoppages'],
    ['uiWaitHideDelayMs', 300, 'Waiting popup close delay (ms)', 'web client index.html: closeWait scheduling'],
    ['stoppagesLookbackDays', 7, 'Recent rest-note counts lookback (days)', 'src/harness.ts: stoppages'],
    ['webAttachmentCacheSeconds', 86400, 'Private attachment HTTP cache maximum age (seconds)', 'src/web.ts: FileReply'],
    ['webInboxLimit', 60, 'Web inbox result count', 'src/web.ts: inbox route'],
    ['uiKbLimit', 200, 'Knowledge result display cap per type', 'web client knowledge-base.mjs: result list'],
    ['uiNarrowBreakpointPx', 760, 'Switch shell sidebar to narrow drawer layout', 'web client shell.css: media query'],
    ['uiUsageMeterThresholds', '70% mid / 90% high', 'Usage meter color thresholds, not admission limits', 'web client index.html: meter'],
    ['cliTranscriptTailLines', 80, 'Default CLI log tail line count', 'src/cli.ts: log'],
    ['cliDmLookupLimit', 200, 'Conversation candidates for CLI DM lookup', 'src/cli.ts: say'],
    ['domainExcerptChars', '280 default; 50/60/80/110/120/200/230/240/300/400/500/700 by context', 'Notification, ticket and search display excerpts; not storage caps', 'src/harness.ts: excerpt calls'],
    ['hostTranscriptExcerptChars', '120 prompt; 200/300/400 tool/result/error contexts; 4000 stderr tail', 'Audit log/display truncation; not runtime token caps', 'src/host.ts; src/accounts.ts: stderr'],
  ] as [string, Value, string, string][]) fixed('Usage and web policies', k, v, d, ref);
  rows.push({ key: 'webPort', group: 'Current web process', description: 'Loopback HTTP port', default: 4780,
    observed: input.port, source: input.portSource, scope: 'Web process', applies: 'Server startup option', reference: 'src/cli.ts; src/web.ts: startWeb' });
  rows.push({ key: 'HARNESS_HOME', group: 'Current web process', description: 'Resolved home served by this web server; not an editable company selector',
    default: 'Default CompanyContext uses HARNESS_HOME or source-relative data/', observed: input.home, source: 'This web server Harness.context.home (explicit company context)',
    scope: 'Current served home', applies: 'Server context; no selection or override created here', reference: 'src/company.ts; src/web.ts: startWeb' });
  rows.push({ key: 'webIdentity', group: 'Current web process', description: 'Human identity used by this web server',
    default: '--as → HARNESS_USER → current home config.json me', observed: '@' + input.me, source: 'startWeb me argument (resolved by CLI me())',
    scope: 'Web process / current home', applies: 'Resolved at server startup', reference: 'src/cli.ts: me; src/web.ts: startWeb' });
  for (const [key, description] of [
    ['accountReferences', 'Account provider/kind/profile or credential-variable NAME is stored in accounts; values are not displayed here. See Accounts.'],
    ['personAndRoleRuntime', 'Staff/position model and account references live in the company DB. Person takes precedence over role, then host/account default. A session retains its assigned runtime. See member/role/session views.'],
  ]) rows.push({ key, group: 'Existing record settings', description, default: 'No explicit override; resolver fallback', observed: null,
    source: 'Per-entity DB values; no single host-wide effective value', scope: 'Account / person / role / session records in current home',
    applies: 'Existing record tools only; this inventory makes no edits', reference: 'src/harness.ts: runtimeFor / explainRuntime / defaultAccount; src/accounts.ts: accountEnv' });
  return { read_only: true, home: input.home, web_identity: '@' + input.me, observed_at: new Date().toISOString(),
    host_observed_at: input.host?.observed_at ?? null,
    notice: 'Read-only audit for the served home. Unknown means no observation, not the default. Company/project configuration overrides are not implemented. Host options do not report or change coordinated admission limits.', rows };
}
