# T138 non-draft management recovery

Isolated base: T100 company-binding checkpoint6b9ede0289be5759997eb0180c7722c946ea5f6f / V501, retaining reviewed T102adbbf0e/V489. No core5d edit, entry mount, backend/auth change, default company or live action is introduced.

## Caller contract

Import createManagementRecoverySource from management-recovery.js. Create ONE application-owned source using the existing V473 general tool wrapper's observations and reconcile callbacks. Do not pass write, construct another transport/state, or create a fake message destination/draft.

```js
const recovery = createManagementRecoverySource({
  observations: binding.tools.observations,
  reconcile: binding.tools.reconcile,
});
const outcomesView = mountMessageOutcomes({
  host: outcomeHost,
  store: messageStore, // optional: same existing message store
  reconcile: origin => messageStore.reconcile(origin, binding.messages),
  recoverySources: [recovery],
});
```

The existing view supports a non-draft source without any message store. Source interface: refresh(), outcomes()/subscribe(outcome), uncertainties()/subscribeState(change), check(recoveryId). Message-only callers remain supported. Generic recovery IDs are operation-specific, distinct from message draft keys.

The V473 ledger has no subscription. Caller must call recovery.refresh() immediately after starting an operation and after it settles, including failure. Capture a management scope before awaiting; do not reacquire the current company in continuation. Refresh belongs to the app, not a disposable view. For example:

```js
let pending;
try {
  pending = scope.tool(name, args); // existing origin-bound caller; not source dispatch
  recovery.refresh();
  return await pending;
} finally {
  recovery.refresh();
}
```

If refresh can throw, the caller must still observe pending so an observation failure never hides the accepted write. Callbacks are the trusted synchronous V473 ledger capabilities; observer exceptions in the recovery source/view are contained. T100 owns eventual entry wiring and explicit asset allowlisting for management-recovery.js; those are NOT changed here. Keep source, shared adapter module/state and message store app-owned across company switches and view/binding disposal. View dispose only unsubscribes rendering. Mounting the source after writes requires refresh to discover currently retained ledger records.

## Identity and state

Only position_define, staff_hire, staff_set, seat_assign and project_define observations are projected. Message/Session commands remain with message state. This is a UI filter, not server authorization.

The source stores UI history/recovery metadata, not a second authoritative mutation ledger. It never calls a tool or modifies transport state or chat drafts. It retains the full immutable UI origin (including company and activation fields), operation and private serialized command fingerprint. Command arguments/results and raw tool rejection text are not exposed by outcome summaries; only company/destination/action/generic status labels are rendered as literal text. A project_define result may contain descriptions/tickets outside D65 summaries: Check returns only succeeded/failed, never that result. Load any details through separately authorized summaries. Raw result/error marker tests cover Check, history and shared view.

Explicit Check rereads the exact same full origin/operation/command. Pending and missing-ACK records allow only local observation; no server reconciliation or resend. A matching terminal result resolves locally. For matching ACK+unknown, final full-identity check and V473 reconcile invocation occur synchronously with no await between them. V473 captures that record before its first await. Concurrent Checks on the same app-owned source coalesce. After reconciliation the source rechecks identity before applying a terminal result.

V473 retains only the latest record per company/key. If a newer operation replaces it before/during Check, the old recovery remains labelled and reports that the matching operation is unavailable/replaced. It never aliases the new operation or clears its lock. A subsequent refresh gives the newer operation a separate control. This patch does not reconstruct old server origins/history or introduce a release/replay policy. No ACK, missing/revoked/unavailable outcome or identity mismatch remains interlocked.

The source/ledger/history is page-local. Reload/cross-tab/process durability, production authorization/projections and live mounting remain separate. Multiple views must share the same source to share Check coalescing.

## Evidence

Run:

```
node --test test/management-recovery.mjs test/message-state.mjs test/message-workspace.mjs test/message-lifecycle.mjs test/message-reconciliation.mjs
node node_modules/typescript/bin/tsc --noEmit
node --check src/web/management-recovery.js
node --check src/web/message-workspace.js
```

32 Node checks PASS (11 new management plus21 preserved messages). New tests use the actual ONE V473 module/state, synthetic trusted callbacks and a small DOM model. They cover pending/late-ACK terminal success/rejection/unknown, genuine lost ACK and zero server calls, unavailable/revoked outcomes, coalescing, same IDs in two companies, full origin/command mismatch, operation replacement during reconciliation, distinct old/new Check controls, actual company-binding switch/disposal, immutable observers, and untouched uncertain chat text/File snapshot in a mixed outcome view.

These checks are not native browser/layout/trusted-input, production auth, live HTTP/entry, durability or provider-launch proof. T100 owns combined entry integration; historical V489/V501 browser/source evidence cannot be transferred to changed bytes.
