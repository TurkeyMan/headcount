# Isolated message outcome reconciliation

Base: accepted pane rebase 7899a0f4fe32f54b8c1c82d2cd85721db266f100 / V417. This patch changes existing message state, renderer, outcome classification and workspace APIs. It leaves T100 shell/index/web wiring and identity/auth/provider activation separate.

## Dependency

Tests retain an unmodified T92 7789eb9461ab12a08be39ad82b8f65487900c9a3 / V471 adapter at test/fixtures/company-message-transport-v471.js. C294 independently passed its bounded injected contract. Application code never imports this fixture. Final composition must use ONE compatible adapter module instance (V473 preserves this API) and ONE application-owned createCompanyMessageState() across wrappers, view recreation and ABA. Never create state per view or copy the fixture into application imports.

Injected transport methods: read(origin,path,signal), write(origin,name,args), observations(), reconcile(origin). Full UI origin is {companyId,companyName,destination,key}; server authorization is independent. Tests use explicit synthetic Alpha/Beta callbacks. No production identity, credential discovery or default mount is added.

## API

- draft.state.uncertain holds a page-local summary. Send stays disabled while text/files remain editable. Existing draft.submit(write,encode) handles known results unchanged. Renderer supplies optional third argument {origin,command:()=>({name,args}),operationFloor:()=>number}, sampling adapter operations immediately before dispatch.
- store.reconcile(origin,transport) explicitly checks the retained operation and coalesces concurrent callers. It matches original UI origin, operation and command name; it never selects the current company. A missing or inconsistent observation keeps the lock. The full command is compared using a private SHA256 fingerprint; a runtime without WebCrypto uses a private literal fingerprint instead (not exposed in UI summaries).
- store.uncertainties() and subscribeState(fn) expose recovery summaries/change notifications separately from append-only outcomes. Recovery summaries retain no encoded image command payload. The private submitted revision/File snapshot remains until a terminal result.
- workspace.reconcile(origin) binds the store and supplied transport, surviving workspace.dispose(). The installer passes it to the existing renderer.
- mountMessageOutcomes({host,store,reconcile:workspace.reconcile}) supplies stable origin-labelled Check outcome controls after controller disposal. Omitted reconcile keeps controls disabled. Only a focused completed recovery control moves focus to its origin-labelled result; polling never moves focus.

## Rules

OUTCOME_UNKNOWN records an unknown outcome and locks Send. Check outcome never dispatches a mutation: it only reconciles and rereads observations. No timeout, cancellation or force-unlock path exists. An explicit check first rereads the same operation in the local adapter ledger, allowing a previously pending interlock to acquire its acknowledgement or terminal result. While pending it remains locked. Lost acknowledgement permits only this local status refresh, never server reconciliation or resend. Missing/mismatched operation, unavailable/revoked outcome or malformed conv_open result keeps the lock.

Known success removes only submitted files and text with unchanged revision. Later edits/files survive. conv_open must return Opened C-n with positive n. An older identical adapter interlock cannot own the newer snapshot; after confirmation its outcome explicitly says the current draft was retained. Known rejection retains the draft and releases the lock only for a subsequent deliberate Send. Navigation/disposal stops reads, not accepted writes or recovery.

The application-owned store/adapter ledger is page-local, not durable across reload, module duplication, tabs or process restart. No missing acknowledgement reconstruction or production persistence policy is invented.

## Checks and limits

Run node --test test/message-state.mjs test/message-workspace.mjs test/message-lifecycle.mjs test/message-reconciliation.mjs. All 21 Node checks PASS: existing initial validation/null/ABA/accepted writes plus unknown snapshot/file retention, concurrent checks, lost ACK, unavailable outcomes, known rejection/deliberate send, older identical operation, wrong company/operation/malformed result, identical IDs across companies, renderer interlock and external recovery after disposal, including a write becoming unknown after disposal and an older pending interlock later receiving ACK/success/failure without clearing the newer draft. Both UI checks are reachable for local reassessment; pending/late-ACK concurrent checks and full-disposal recovery are covered. Exact command-argument mismatch and the no-WebCrypto fallback are also tested. Focus checks use a small DOM model.

TypeScript noEmit, JS syntax and diff checks PASS on the fix. Baseline smoke42 previously passed on V486; this delta changes only the isolated UI modules/tests/docs. Native browser/layout/trusted input, combined T100 entry, production identity/mount and live behavior are NOT RUN for these new bytes. Historical V353/V450 browser evidence does not cover this patch.
