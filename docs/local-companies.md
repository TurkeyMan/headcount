# Local companies in Serve

This opt-in uses the existing loopback Serve listener and configured local operator model. It is not individual Windows authentication or remote login. Any local client within that existing trust boundary can act within the explicitly configured company grants. D73 remote implementation remains paused.

`harness serve --companies <absolute-config.json>` (or `harness web --companies ...`) loads the explicit configuration before primary Host startup. Omit the flag for the unchanged default. The ordinary app gets a Companies link; `/companies` uses one active-company picker for Projects and inherited form scope, with a link back. No company path is accepted from a form as an identity credential. The registry/operator/owning DB paths stay server-side.

Configuration version1 contains `revision`, `operator` matching Serve's existing configured operator, and `companies[]`: stable `id`, `label`, canonical existing `home`, existing active-human `operator` handle in that DB, exact `reads` (`state`, `positions`, `projects`) and `writes`. Each write grant specifies `command: project_define`, exact project slug `target`, `intent: create|update`, allowed `fields` and allowed `relatedStaff` handles. There is no wildcard write target or runtime grant. Project create uses Active, matching the existing tool; blank lead does not clear a lead. All existing tool permissions still apply.

Example planning identities are OpenWatt/openwatt at `D:/Companies/openwatt` and BeautifulCode/beautifulcode at `D:/Companies/beautifulcode`. The app/coordinator is Headcount at `D:/Companies/headcount`; no third company runtime is created. Known projects are OpenWatt's openwatt/openwatt-web/openwatt-droid and BeautifulCode's rapport/tortilla/ifritview/offcut/expedition. Actual operator records, appointments, exact action grants and live files require owner approval and inventory; this feature creates none automatically. A missing directory, harness.db or operator fails startup instead of provisioning or copying primary staff.

Before listen, all roots and DB files are validated together, including nested/alias roots and duplicate DB identities/hardlinks to primary. Then each secondary opens through the existing serialized DB initializer and Harness account-default initialization; no Host, scheduler, provider probe/refresh or usage loop is constructed. Initializers can commit compatible migrations per DB before a later mapping error; startup failure closes owned handles, not a cross-company rollback. Coordinate any live DB bootstrap with the Serve owner and use approved consistent backups first.

Read/write/outcome grants are reloaded from the configured file for each authorization. Registry/mapping/file identity changes fail closed until restart; grant removal takes effect without retaining a previous grant. The same canonical registry revision must be preserved for grant-only edits. Editing policy is an operator action, not a browser endpoint. Filesystem replacement races/ACL enforcement are outside this local product's guarantees.

New `/api/companies/...`, exact `/api/outcomes` and `/api/company-management` are owned by the strict company mount, including disabled/denied/unknown cases; there is no primary fallback. Legacy `/api/tool` and `/api/accounts/refresh` remain on the original Harness only. Same-loopback authorities and Origin/JSON checks apply. Bootstrap sends only display-safe descriptors/read path names, never operator maps, grants or DB paths. A failed browser install stays unavailable and never starts ordinary primary refresh on that page.

Normal project.status events and durable inbox notices are preserved for leads/subscribers in the owning company. The mount does not enqueue prompts or change session scheduling state. A separately authorized future Host may deliver these stored notices under its normal policy.

Shutdown uses the existing web close promise: finish admitted HTTP work before closing secondary DB handles. It does not stop/restart any secondary runtime because none exists. Rollback removes `--companies` or the mount configuration during a separately authorized normal Serve restart; preserve all company databases and committed project changes. Re-enable with the same approved canonical config to recover those rows. Do not restore old authority/DB snapshots to create capacity or retry unknown writes.

The close path explicitly tracks company/outcome handler promises in addition to draining sockets, so a client disconnect does not permit closing DBs ahead of awaited application work. Current strict management DB effects are synchronous after body parsing; a test-only async handler delay exercises the broader shutdown contract. Startup rechecks the opened SQLite filename and current file identity against preflight; this is not atomic hostile-filesystem ABA protection.

One browser-owned ledger keeps accepted operation origin and Check across company switches. Missing ACK remains unknown and is never replayed; outcome reads reauthorize the original company. State remains memory-only across full page reload/navigation; this release does not add durable recovery or remote identity.

Verification entry points: terminating `test/local-companies.ts` for real startWeb HTTP and lifecycle; nested `test/browser/local-companies.ts` uses the same Playwright Chromium layer as `test/browser/web-boot.ts` to click the actual link/picker and create/edit/Check. Tests use disposable seeded homes and preserve their evidence. No live setup, grant changes, migration, restart or exposure is authorized by this document.

## Nonexecuted activation and eight-project seed proposal

`docs/local-companies.example.json` records all eight exact project targets, create/update intents and fields; `manu` is the proposed internal existing operator handle, not a per-viewer login. Confirm that exact active-human handle and its management seat in primary and both secondary DBs before approving the file. All users of the existing local page share that configured local operator and can select all configured companies; there is no per-person company setup. The example is not an installed grant.

Before live steps the owner/Serve operator must approve the exact reviewed code, canonical roots/existing DBs, current-record inventory, internal operator mappings, grant file, consistent backups and ordinary restart window. This work has not inspected or mutated live DBs. For already initialized homes do not run init again, change account IDs, overwrite names or seed over existing rows.

Existing seed path: `src/cli.ts` `init()` creates the standard baseline organisation, human principal, config and templates; then the existing `project_list`/`project_define` tool path in `src/tools.ts` calls `Harness.defineProject`. These commands do not start Serve/daemon. Init also creates the normal Morgan/Pat staff records, which requires owner approval of that baseline; no Host is started for those homes. Use the following **only after separate authorization**, from the exact reviewed checkout:

```powershell
# OpenWatt
$env:HARNESS_HOME='D:/Companies/openwatt'; $env:HARNESS_COMPANY='openwatt'
# If uninitialised and approved: node src/cli.ts init --me manu --name Manu
node src/cli.ts --as manu project_list
# After inspecting the inventory, create only missing approved slugs; existing rows are kept.
node src/cli.ts --as manu project_define slug=openwatt name=openwatt
node src/cli.ts --as manu project_define slug=openwatt-web name=openwatt-web
node src/cli.ts --as manu project_define slug=openwatt-droid name=openwatt-droid

# BeautifulCode
$env:HARNESS_HOME='D:/Companies/beautifulcode'; $env:HARNESS_COMPANY='beautifulcode'
# If uninitialised and approved: node src/cli.ts init --me manu --name Manu
node src/cli.ts --as manu project_list
node src/cli.ts --as manu project_define slug=rapport name=rapport
node src/cli.ts --as manu project_define slug=tortilla name=tortilla
node src/cli.ts --as manu project_define slug=ifritview name=ifritview
node src/cli.ts --as manu project_define slug=offcut name=offcut
node src/cli.ts --as manu project_define slug=expedition name=expedition
```

Set each per-home environment **before** any approved init command. The blocks above are a proposal, not an automatic idempotent seed script: `project_define` is an upsert, so confirm absence before each create. A new project requires an explicit name; the proposed display names above match the approved slugs pending owner confirmation. Do not invent tickets, workload, project leads or workdir grants. `D:/Code/<project>` references do not authorize writes there.

T113's existing `tools/plan-company-bootstrap.ts`/`src/company-bootstrap.ts` remains a JSON-only dry-run validator with canonical registry/snapshot and explicit origin checks. Its manifest requires synthetic workload/tickets and is not a live apply tool; do not fabricate tickets to force the project-only seed through it. Reuse its read-only planning/inventory discipline. When real workload/appointments are supplied, that separate planner can prepare their richer seed.

For enabling, restore the approved primary Serve home/user environment and add `--companies <approved absolute config path>` to the existing operator-managed Serve invocation, preserving its pinned preload/follower/restart setup. Verify the primary app, actual Companies link, both company lists and one approved project operation; verify no secondary sessions/queues/probes/usage changes. To roll back, remove only that flag/config mount in the ordinary approved restart procedure, retain the DBs/grant history/committed rows, and verify primary still works. Re-enabling the approved config must reveal retained projects. No actual operator script is modified here.
