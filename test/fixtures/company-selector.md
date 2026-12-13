T-88 fixture seam (base 5192f7b)
================================

Run `node --test --test-isolation=none test/company-context.test.mjs`.
Run `node test/company-selector-server.mjs`, then open http://127.0.0.1:18688.
This server serves three static files; it imports no Harness/DB/host modules.

Browser checklist at desktop and 400px width:
1. Company selector remains at top-left, labeled Company; all controls fit width.
2. In Alpha enter `Alpha draft`, start delayed Read and Save, immediately switch Beta.
   Beta must show empty draft/cache; delayed Alpha completion must not change Beta.
3. In Beta enter `Beta draft`, Read and wait, Emit event. JSON must say beta/T-1/S-1.
4. Return Alpha: Alpha draft restored, no Beta data. Switch Beta: Beta draft/cache restored.
5. Start Alpha read, switch Beta then Alpha within 1.5 seconds: old Alpha result must not appear.
6. Unknown company clears view, resets selector, disables actions. Select known company to recover.
Capture desktop and 400px screenshots and outcome. Automated tests prove captured write
targets, late events and error responses as well as abort-insensitive adapter behavior.

Integration boundary
--------------------
`createCompanyContext(companies, adapter)` takes a validated immutable registry snapshot
with `{id, name}` entries. Names are display-only; IDs are exact opaque strings.
Adapter read(id, request, AbortSignal), write(id, command) and subscribe(id, emit)
return Promise<data>, Promise<data> and unsubscribe respectively. Data must be
structured-cloneable. Aborting a read is advisory; epoch rejection is authoritative.
Registry discovery is injected, not a production listCompanies endpoint.

Mount `mountCompanySelector(root, context, render)` outside current renderers.
Render receives a cloned active snapshot or null; null must clear the prior view.
Route/draft updates go through context methods; cache is populated only by current reads.
Adapters must use the supplied company ID for every operation and never consult mutable
global selection. Treat events as data; no adapter-side view mutations. Mutations are
bound with action(command) when the user starts an action/opens confirmation, then invoked
later; changing company never changes the target. A stale response returns {stale:true}
without its payload; callers must ignore it. Current errors propagate to the caller.
Use a captured action, not a newly bound action after an asynchronous confirmation.

Unmount selector to remove its observer/listener; dispose context to invalidate reads and
subscriptions. No global hash, storage, URL/auth/event transport or production renderer is
changed. Future renderer integration must remove its own old asynchronous effects and
observers on each snapshot/company transition, and handle current read/write errors.
Server contract and activation remain separate launch gates under T-42.

Riley constraints (C-212)
------------------------
This fixture is client view hygiene, not an authorization or company data boundary.
Production must bind and authorize company context server-side on every read/write/event.
A write accepted by the originating company continues even after navigation; epoch checks
cannot cancel or undo it. Production confirmation must name the captured destination and
an origin-labeled notification/history channel must surface that write's outcome without
placing it in the new company's view. That channel is outside this fixture, which drops
stale response payloads. Do not activate production writes using this fixture alone.
