# T-113 synthetic company/project dry-run

Standalone preparation against T-92 `5471268b28eef8bfe5b40bccc6211775a0c28602` (V-303).
Consulted Riley and coder-t92 in C-369 before implementation. No existing module,
schema, registry contract, default single-home entry or production wiring changes.

`src/company-bootstrap.ts` validates synthetic manifest JSON and emits a deterministic
plan. It only observes filesystem directory/canonical-path state; it never opens a
DB or writes files. `tools/plan-company-bootstrap.ts` reads three explicit JSON
files and writes the plan to stdout (validation failure: stderr, exit 1, no plan).
There is no apply flag, default home, production writer or registry persistence.

```
node --disable-warning=ExperimentalWarning test/company-bootstrap.ts
node tools/plan-company-bootstrap.ts <fixture-root>/manifest.json <fixture-root>/snapshots-before.json <fixture-root>/authorized-origins.json
```

The fixture prints its fresh root under the checkout's parent directory. Retained
JSON includes the two sample companies, immutable before/after snapshots, separate
authorization inputs and exact before/after plans. Paths are real fixture paths,
not invented production roots. To reproduce on another machine, run the fixture
to generate new existing directories and inputs. Given identical inputs and
unchanged filesystem observations, output bytes are identical; relocation changes
paths and therefore output bytes. No child/provider/service runs in the fixture.

## Inputs and trust

`BootstrapManifest` and `AuthorizedOrigins` export strict validation schemas; unknown
fields reject. Manifest version 1 requires `synthetic:true`, explicit registry
revision and registrations `{id,label,home,enabled,principals}`, principalId, actor,
workload and projects. Each project uses the current slug/name/description/lead
model, milestone key/title, and tickets with key/title/brief/owner/assignee,
optional milestone key, dependency keys, explicit workdirs (possibly empty for
planning work) and acceptance checks. No staff, roles, accounts or repo schema is
created. Staff must already be active in that company's explicit snapshot.

Registry registrations and principal IDs are trusted operator preparation input,
not a client authentication mechanism. CompanyRegistry enforces its existing
stable-ID syntax/uniqueness, enabled/principal authorization, existing canonical
absolute directory and disjoint-root rules. Disabled entries also participate in
root uniqueness. Snapshot `{companyId,home}` must match the registration. The
read-only `bootstrapSnapshot(h)` adapter accepts an already explicitly bound
Harness and reads current staff/projects/milestones/tickets/checks/dependencies in
one transaction; it does not open a DB or select a default context. Never obtain
these trusted inputs from the selector/client and treat them as authorization.

Authorized origins arrive **separately from the manifest** from a trusted operator:
`{companyId,projectSlug,ticketKey,path,authorizationRef}`. A reference records approval
provenance; it is not a credential or independently verified authorization service.
Each requested workdir must be within exactly one canonical approved origin for
that exact company/project/ticket. Project membership and colliding local IDs never
provide grants. Missing roots, aliases/junctions (including nested aliases), private
company-home overlap, cross-company origin overlap, traversal beyond an origin,
ambiguous origins and duplicate paths reject. The operator must supply the complete
relevant registry/authorization inventory: omitted external companies/paths cannot
be discovered by this offline tool. There is no live scan.

## Plan and conservative matching

Companies and projects sort by identity; milestones sort by manifest key; tickets
sort topologically with key tie-breaking; checks/dependencies/workdirs sort. Cycles,
missing references, duplicate keys/titles and unknown staff reject. Planned fields
are explicit; no parent/project workdir inheritance is used.

The planner matches existing projects by slug, milestones by title within that
project, tickets by title within that project. Multiple matches reject. A matched
record with differing requested fields rejects rather than overwriting it; default
active project/open unscheduled milestone/open task expectations must also match.
Exact matches emit `keep` with the existing local ID; absent records emit `create`.
Manifest keys are **not** stored as new persistent IDs. Title matching is only a
disposable-fixture heuristic: renames can look like new records, and concurrent edits
invalidate the snapshot. Neither output nor a snapshot authorizes later execution.
An operator must resolve renames, revalidate all fields/paths/identity/grants at any
future separately authorized application, and establish durable production identity
and transactional concurrency behavior. This ticket supplies no such application.

## Verification and limits

The test-only application function is private in `test/company-bootstrap.ts` and
accepts only Harness instances constructed in that test's newly owned fixture root.
It uses existing `defineProject`, `setMilestone`, `createTicket` APIs. It applies the
initial plan, replans to all `keep`, applies again and compares complete snapshots.
Two homes intentionally collide on project slug and project/ticket/staff/role IDs;
`grantedDirs` and `writableDirs` remain company-local. Nothing queues a runtime turn.
The fixture retains its own databases/paths as evidence and closes DB handles.

Production blockers remain printed in every plan: actual company identity/workload/
staffing, principal mapping, approved roots/grants, review and explicit activation
authorization. This does not qualify production authentication, filesystem ACLs,
global admission, process supervision, repo lifecycle or useful real workload.
No live DB/account/credential/provider/ACL/service edits, push, merge or restart.
