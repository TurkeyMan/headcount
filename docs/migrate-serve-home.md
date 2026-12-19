# Move a legacy company into a dedicated Serve home

Run this from the reviewed Serve checkout. The migration preserves the registered company ID, auth
grants, peer entries, and mirrors. It leaves the original data as an offline rollback copy.

## Prepare

1. Stop Serve gracefully and wait for its PID to exit. Stop any other database writers and prevent
   the old launcher or a restart waiter from starting during the cutover. Finish any in-flight
   landing or follower deployment first.
2. For a pinned Serve, install the reviewed *pair* `src/landing-preflight.ts` and
   `src/landing-worktree.ts` together in a new operator-owned directory outside the checkout,
   Git directory, and data homes. Pass the installed preload to `--preflight`. The migration
   validates both files against the checkout and prints the SHA-256 pair to use in the persistent
   launcher. Keep the existing reviewed CI workflow pin. A mismatch with the checkout is reported
   separately. See [the deployment runbook](dependency-deployment.md) for pinning and the dependency runner.
3. Use the normal operator environment for the migration, including the follower source and mode,
   CI pin and any sandbox or GitHub CLI settings. Give the operator exclusive write access to the
   destination and sufficient free space for both the old and staged data. The company destination
   may be absent or empty. Existing Serve data with the same name is a conflict to reconcile first.
   Reconcile explicit auth, forge and mirror location overrides before using the default layout.
   Save a copy of the original Serve registry outside the homes before applying the cutover.

In PowerShell from `D:\Code\harness`, with the normal launcher environment loaded:

```powershell
$preflight = "$env:USERPROFILE\.harness-operator\landing-preflight\v3\landing-preflight.ts"
$move = @(
  '--from', 'D:\Code\harness\data',
  '--serve-home', 'D:\Companies',
  '--company-home', 'D:\Companies\headcount',
  '--web-dir', 'D:\Code\headcount-web\src\web',
  '--preflight', $preflight,
  '--port', '4780',
  '--max', '12'
)
node --disable-warning=ExperimentalWarning tools/migrate-serve-home.ts @move --dry-run
node --disable-warning=ExperimentalWarning tools/migrate-serve-home.ts @move
```

Omit `--preflight` for a Serve without configured landings. `--web-dir` is optional and overrides
`HARNESS_WEB_DIR`. Omit both to run Serve without a web client (API only). Use `--no-launch`
to publish the layout for inspection without starting Serve. Dry run checks paths, collisions,
PID markers, the listener port, registry shape, file types, links and the supplied preload.
SQLite locks, journals, registration and integrity are checked on apply because opening a WAL
database can change its sidecars.

## Verify and keep the launcher in sync

The script reserves the SQLite databases, snapshots committed pages through SQLite's backup API,
and validates the staged databases. It copies completed legacy follower history and the process
hold into `serve.db` through the standard Serve importer. If a copied `serve.db` already owns
that state, its import markers keep the existing state authoritative. The registry is replaced
after the company and Serve files are in place.

The existing Serve registry takes precedence. If missing, the script uses the legacy registry
or creates one from the registered company and its local owner. The company ID stays the same.
Session home and launch paths, recorded worktree paths and their local Git pointers are rebased.
External paths, grants, native runtime records, and historical text stay in place. The script
recreates ordinary links without following them. A Serve-managed mirror's alternate is checked
against its own staging repository and rebased to the moved object store. Other alternates,
linked credentials or Git metadata, and worktree pointers outside the data tree require
operator reconciliation. Old PID, restart and lease files are excluded from the copied data.

The launched process runs from the same checkout with the new Serve home and no legacy company
override. The command returns after the loopback listener responds and `serve.db` reports the
new child's PID. Its stdout and stderr go to `<serve-home>/logs/host-serve.out.log` and
`<serve-home>/logs/host-serve.err.log`. Sign in and open each company. To check the company
record separately, run `src/cli.ts company-check` with `HARNESS_HOME` set to the new **company**
directory and `HARNESS_COMPANY` set to its unchanged ID.

Update the persistent launcher with the printed `--import` and hash pair, `HARNESS_SERVE_HOME`,
`HARNESS_WEB_DIR` (needed for the browser UI), and new log paths. Remove the legacy `HARNESS_HOME` and
`HARNESS_COMPANY` selections and point any `--companies` override at the updated registry.
The migration does not edit the operator's launcher or install the dependency runner.

If startup fails after publication, inspect the new logs and reported PID before relaunching
from the new layout. If migration is interrupted before publication, stop all related processes
and inspect the migration lock, staging directories and any promoted files before retrying.
To return to the old instance, first stop the new one and restore the pre-cutover registry and
launcher settings. Any writes made after cutover need to be reconciled before returning to
the old copy. Keep the old data and a copy of the original registry until the operator verifies
the cutover.
