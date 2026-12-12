# Shared worker directories: permissive first cut (D60)

The operator can configure shared write directories for every agent role in a host. Existing session-home and currently assigned open-ticket access remains. No role/grant registry, authority workflow, new DB schema or admission engine is included. T135/T136 track those deferred features.

## Configuration

Set `HARNESS_WORKER_WORKDIRS` to a JSON array of existing absolute directories in the **host process environment**, before starting the reviewed version. Example for the operator to review, not a command run by this ticket:

```powershell
$env:HARNESS_WORKER_WORKDIRS = '["D:/Code/harness"]'
```

This is a broad shared write grant to that exact configured tree, including its writable descendants. Choose the intended checkout/workspaces explicitly. Nothing infers a root from role title, account or model. Leaving the setting unset (or `[]`) adds no shared roots. Invalid JSON, relative/non-directory/unavailable roots or more than64 entries fail clearly at host construction; there is no alternate-path fallback or automatic ownership/ACL repair. Configured roots are canonicalized and deduplicated. Embedders may provide `HostOptions.sharedWorkdirs` instead; it overrides the environment, including an explicit empty list.

The setting is captured per Host instance and applies to all roles/accounts using that instance. This first cut targets the current owning Harness/DB; a multi-company embedding must supply explicit per-Host lists, rather than accidentally sharing one process-wide environment list across companies. Host restart/recreation is needed to change shared configuration. This ticket changes no running host/environment, config file or live DB.

## Backend behavior and visibility

- Claude receives shared plus ticket directories through `additionalDirectories`; its existing file-tool policy checks the same home/shared/ticket union. This supplies configured workspace access; it does not establish OS confinement over arbitrary shell commands or bypass a managed denial.
- Codex remains `approvalPolicy=never`, `sandbox=workspace-write`, with the existing Windows sandbox selection. Every `turn/start`, including home-only turns, carries an explicit workspace-write policy using the additional directories and the unchanged `HARNESS_CODEX_NETWORK` behavior. Home is implicit `cwd`, not redundantly added to the extra-root ACL setup. No full-access mode/profile switch or escalation is used.
- Roots canonically within the same session's already-granted home (including missing descendants resolved from an existing ancestor) are omitted from additional directories. Other ticket roots remain even if currently unavailable; only duplicates and redundant home roots are removed. This avoids redundant home-subfolder setup requests; it is not a general repair for T104's remaining setup failure.
- Each query/turn resolves current ticket assignments/status. Closing/reassigning a ticket removes that ticket's contribution on the next launch. Shared and home access remain. A running command is not retroactively changed.
- The system prompt lists operator shared roots; launch diagnostics and the session transcript record `configured` backend/root lists. `Host.workspaceView(sessionId)` exposes the same configuration for operator diagnostics after a session has a home. These are requested/sent workspace settings, not proof of native effective policy or resource readiness.

Both normal CLI Host construction paths consume the environment automatically. No new CLI flag or database migration is required. Web system-prompt preview uses the process environment; an embedding overriding HostOptions must use its Host workspace view for the exact override.

## Limits and verification

This first cut changes native-runtime workspace configuration and Claude's existing tool callback. Harness-managed file tools such as attachment/vault routes retain their existing home/ticket authorization; this setting does not silently expand those independent tool policies. Browser connector availability, explicit native-app denial, headed Chromium defects, Git ownership/trust, protected metadata, OS ACL setup, network restrictions and managed policy are separate. A shared path does not override them. No denied operation was retried or redirected.

Model-free fixtures exercise canonical config/errors, home descendants, siblings, both real Host provider entry points, Claude file-tool checks, different roles, resumed turns/root removal, configured diagnostics and home-only network preservation. They mock provider dispatch and do not qualify actual new external-root access in a native session. The environment setting is never applied to the live host during these tests.

Run only the new suite and ordinary baseline checks authorized for this source:

```text
node --disable-warning=ExperimentalWarning test/worker-workdirs.ts
node node_modules/typescript/bin/tsc --noEmit
```

The branch is rebased onto current main be5f37a (reviewed T1 and linear landing support) and intentionally excludes the larger D51/D53 metadata/fixture-policy framework. Preserve operator networking/npm-cache, T90 cost, T94 picker and T95 refresh. The target includes its reviewed account/model/pacing and restart/landing integration; pending T92 or later queue/main changes need their own reviewed composition. Do not rerun or redirect original denied D51 suites.

## Operator delivery and rollback

Verify the exact reviewed candidate and current-main ancestry before any separately authorized merge/restart. Keep existing operator sandbox/network/npm-cache settings and data/seed untouched. Select shared roots explicitly, apply only the host environment setting at the normal operator-controlled start, and inspect per-session configured-root diagnostics. Any native denial is reported as a separate unresolved layer; no alternate launcher/profile or ownership/trust repair follows from this feature.

To remove shared configuration, unset `HARNESS_WORKER_WORKDIRS` or set `[]` and recreate/restart the Host through its normal authorized lifecycle. Home/current-ticket rights remain; active commands may retain their turn's snapshot until stopped/completed. Source rollback uses the reviewed prechange commit/merge history. No live rollback/restart is performed by the author.
