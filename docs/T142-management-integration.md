# T142 isolated management integration

## Pins and ownership

UI starts from reviewed T140 a2f199e30ca9ecacdfacac3c3ab415e5d0178abc/V514 (parent blocked V509 retained). Reviewed T1381a96c52f27d20a0ba5526fc88d5d92d6982501ca/V507 merged cleanly, preserving its management-recovery.js and message-workspace.js bytes. Backend is a SEPARATE read-only companion checkout at exact b7e0f5dc7fb85deea914874bac700f0c07a4b34a/tree32ab7875a56624e8e0b99410c0acd9fb172be9a6/V508. Backend files were not merged into the UI tree or edited. T92 owns later full company/backend convergence. Core5d/V492,V501,V507,V508,V509,V514 remain immutable. D67/V517 is NOT consumed. Native evidence is separate and must follow source review.

The packet supplies both exact source exports and refs so the combined fixture can be recreated; do not blindly merge backend into the UI. T142_BACKEND_ROOT selects the pinned companion source directory. Tests import only CompanyApplication/registry/gateway/admission/DB/Harness/tool modules; no Host, provider, native helper, child-process/crash test, live company root or production resolver is invoked. Admission global/company caps are zero and dispatch callback is forbidden/counted.

## Application lifetime and entry

management-application.js owns ONE V473 adapter module instance/state and stable message/tool wrappers, ONE V507 source and ONE existing outcome renderer. Selection/binding replacement reuses these. Credential callback or ledger replacement is rejected before disposing active UI. Source is refreshed immediately after a write starts and in finally after settlement, including accepted work whose view was disposed. No ledger subscription is invented. App-owned outcome host is a scrollable sibling of shell.viewHost in the work column, outside company-cleared DOM; no overlay hides form controls. Binding disposal never discards accepted outcomes or source history. Ordinary startup never calls configureCompanyManagement, mounts no ledger/outcomes and keeps Projects hidden.

Actual entry/null/route functions are executed against the real HTTP fixture using a DOM-model shell. Rebinding while ACK is held retains source/state/host without duplicate subscriptions; original-company completion never populates the new company. Message wrapper shares state but message UI is not activated by this checkpoint; V507 mixed-feed component checks remain separate32-case evidence.

## Project recovery caller

T140 typed create/project identity and owning-form cleanup are retained. On OUTCOME_UNKNOWN the form records full observation origin, operation and immutable command, separately from its current view generation. Only terminal events from THIS source with matching recoveryId/full origin and current ledger command/operation can begin recovery. The form also inspects history after installing its lock to catch a terminal event that arrived before catch. Pending/unknown/rejected Check/missing/replaced records do not unlock.

Even known terminal Check does not grant details: a fresh current-origin D65 Projects GET must succeed before enabling editing/rebasing. Summary success/error is guarded against form generation and company ABA, with another exact ledger check after await. All input values are preserved; no message draft/File completion is called, no ledger record cleared and no write replayed. Denied summary removes unavailable presentation while retaining private form state. A newer pending/unknown operation cannot be unlocked by an old event. Known successful edits rebase against the authorized summary, so unchanged Save is a no-op. Raw Check value/error is never used as summary or rendered.

## Real grant-separated roles

Basic positions are not full editors. The caller independently requests role-editor/:slug,role-runtime/:slug and accounts. Missing any required grant shows the granted summary/details read-only with disabled Save, not editable empty defaults. With complete projections, the existing role/staff actions keep their captured scope and use the explicit override/effective values. Selecting a different account requires exact role-account-model/:slug?account=...; current-role resolution is NOT a counterfactual clear preview. Unsupported clear-account/model defaults remain unavailable. Worker model lists and role kind changes are not edited; worker dispatch UI is disabled. Scoped role creation is unavailable because no existing-role projections authorize a blank editor. Classic startup semantics remain separate; classic literal-new role issue filed T144.

D65 root roles use reports_to:null; the old tree expected ''. A retained failing regression now passes after normalizing only the root comparison. Held role detail and account-model success/error after selection/ABA cannot repaint or enable a different selection. GET grants do not become server write authority: writes still use existing callTool authorization under synthetic full-tool human mappings. There is no grant-push service or new production write policy. D67 normalization is a separately accepted revision, intentionally excluded.

## Evidence and limits

37 actual V508 HTTP scenarios use two disposable homes with matching project/role IDs/slugs, approved projection fields, denied vs empty, existing project/role writes, switch/ABA, pending/noACK, held/late ACK, actual revoked outcome read, known success/rejection Check, genuine lostACK/no reconcile/no resend, old control vs newer operation, terminal-before-catch replay and fresh summary denial/held response guards. Exact entry source is separately exercised for lifecycle/roles/rebinding. Prepared same-origin fixture serves the exact current frontend plus actual backend, with synthetic credentials/grants and dispatch0. It does not launch a browser.

Final checks:15 focused scripts (including actual HTTP/entry/fixture, T14033+minimal regression and scoped entry),32 management/message component cases,typecheck,43 smoke and full inline module imports syntax PASS. test/company-entry.mjs was adapted from the old fake new-role fixture to explicit approved existing-role DTOs/application lifetime; its original missing-sandbox failure is retained, not claimed passed. Native/trusted input/layout/touch/dark-mode/reload durability NOT RUN. Synthetic read/write projections and safe UI labels do NOT establish production audience/result entitlement. Existing V508 write receipts/outcomes can include description/ticket details; this checkpoint's safe display is not server redaction or permission.

## Reproduction

From the UI checkout with existing dependencies and the exact backend companion:

- node test/t142-integration.mjs
- node test/t142-entry.mjs
- node test/t142-fixture-http.mjs
- node --test test/management-recovery.mjs test/message-state.mjs test/message-workspace.mjs test/message-lifecycle.mjs test/message-reconciliation.mjs
- npm run typecheck; npm test

Prepared native fixture ONLY after independent source review and separate permission: node test/t142-fixture.mjs --serve prints an owned loopback URL, never launches a browser. Two DB homes and the authority file live only under its owned temporary root. Ctrl+C closes only owned server/DB/store and removes that root. To model grants use POST /fixture/control with {company,resource,target,enabled}; {holdWrites:true|false} holds/releases an accepted command. These controls are fixture-only, not app authority APIs. Inspect1280/400 Projects create/edit, unknown/Check, origin labels through switch and separate role grant controls. Stop on denial; no retry/alternate launcher. Do not use production records/credentials/paths or shared checkout.
