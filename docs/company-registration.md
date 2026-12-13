# One owning company record per database

Each registered SQLite database contains one `company` row: `id`, display `name`, canonical existing `home`, and `owner_id` referencing its own staff table. `owner_handle` is returned by readback for operator confirmation; it is not stored as a second identity. The active human owner is metadata, not an authentication identity, action grant or runtime permission. `startup_guidance` is not a company registry.

The empty table is installed inside the existing serialized DB initializer. No company row is inferred or backfilled by startup. Existing Serve and restart behavior remain compatible with an unregistered DB while the explicit registration is rolled out. The common selector and route binding belong to T219; this change adds no page, mount or routing exception.

## Interface

`src/company-registration.ts` exports:

- `CompanyRecord {id, name, home, owner_id, owner_handle}`.
- `checkCompany(context): CompanyRecord | null`: existing-file read-only SQLite preflight, without the initializing DB constructor. Missing schema/row returns null. Missing file, noncanonical home/file, mismatched runtime ID/home, or unavailable/inactive/nonhuman owner throws. It never creates a home or record.
- `readCompany(db): CompanyRecord | null`: the same validation on an already-owned DB handle, without reopening or closing it.
- `registerCompany(db, {name, owner: handle}): CompanyRecord`: serialized transaction, explicit insert or identical metadata no-op. Conflicting metadata fails without an update. Used by init after the local owner exists.
- `registerExistingCompany(context, input)`: read-only existing-file/owner/metadata preflight before normal serialized initialization, then rechecks identity/record/owner inside registration. A pre-existing conflict fails before unrelated schema changes. A concurrent conflict is rejected, never overwritten; normal compatible initializer changes can still commit before this later failure.

The stored ID is exactly `CompanyContext.id` under the same launcher inputs as Serve. It is not the display name and is not hard-coded to `headcount`. When `HARNESS_COMPANY` is absent, today's context ID derives from the home path. Relocation therefore changes runtime identity and fails validation; this operation does not move/rename a company or rewrite environment, child handshakes, filesystem paths, sessions or records. Canonical case comparison follows existing platform rules. Pre/post file checks require local filesystem trust and are not atomic hostile replacement/ABA enforcement.

## Headcount registration in place — nonexecuted operator proposal

Before approval, Morgan must inventory the existing Serve launch environment, exact home/file/runtime ID, active local human owner, installed source and backup/restore procedure. Use the existing home where Headcount already runs. Do not create `D:/Companies/headcount`, copy a live DB, or substitute a new runtime ID. Do not run init against this populated DB.

1. Approve the exact reviewed revision and a maintenance window. Preserve the existing pinned preload/follower/restart invocation. Quiesce writers using the ordinary approved shutdown procedure before backup/registration; do not kill workers or bypass a drain failure.
2. Make and verify a consistent SQLite backup through the operator's approved procedure, covering committed WAL state and associated config/records. A bare copy of only an active main DB is not a consistent backup. Record source/config/environment and backup hashes outside the DB. This ticket performs no live backup or registration.
3. From the reviewed checkout, use **the exact same explicit home and company environment as the running Serve**, including leaving HARNESS_COMPANY unset if that is how it currently launches. Do not rely on this checkout's default `data` directory. Confirm `manu` below is the actual approved active local HUMAN handle; replace it only from the approved inventory.

```powershell
# Restore the existing Serve HARNESS_HOME and HARNESS_COMPANY inputs first; do not invent replacements.
node src/cli.ts company-check
# Before first registration: expected "Company is not registered"; no schema/data write.
node src/cli.ts company-register --name Headcount --owner manu
node src/cli.ts company-check
```

Read back all fields against the inventory: existing runtime ID, Headcount name, exact canonical home, existing DB-local owner ID/handle. Repeat the identical register command if needed; it must preserve the existing row. Any mismatch stops the operation. Do not delete the row or change an ID to make a check pass. The register command is an explicit administrative operation under the existing local filesystem/operator trust; it is not a browser API.

4. Verify ordinary Headcount behavior and the existing Serve startup/close path under the approved operator procedure before introducing any other database. This ticket's disposable HTTP proof covers default-off startup before/after registration; it does not authorize a production Host/restart or held qualification test.

## New initialized databases

For an approved **new empty** company home, the ordinary init path can create the same record immediately after its human owner exists:

```powershell
# Example only: explicit approved empty home/runtime ID and human identity required.
node src/cli.ts init --me manu --name Manu --company-name BeautifulCode
node src/cli.ts company-check
```

Init without `--company-name` remains compatible and creates no record. Adding one later uses the same explicit register command. Init creates the existing standard organisation/config/templates; it does not start a Host. This command is not a way to reinitialize Headcount or repair a mismatched registered DB.

The downstream rollout must register and verify OpenWatt and BeautifulCode using this same metadata contract, then seed only approved missing projects through the existing project tools. The previous V709 two-company Projects-only activation proposal is superseded by V712/T219's common normal app plan. No secondary provisioning or eight-project activation is executed by T218.

## Rollback

If code rollback is needed, use Morgan's normal authorized source/Serve lifecycle and retain the additive company table/row and all existing business data. Older code ignores the extra table; it need not be dropped. Do not restore an old DB snapshot as a routine code rollback, delete records, move homes, rename runtime IDs or overwrite an owner to hide a conflict. Diagnose a failed check with the current data intact. A data restore is a separate operator-approved recovery procedure.
