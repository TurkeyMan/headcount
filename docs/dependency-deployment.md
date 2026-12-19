# Manager-triggered dependency deployment

The standalone bootstrap deploys an exact, verified GitHub master commit with a changed npm lock. It can upgrade a running Serve that predates the bootstrap. It uses the existing manager restart command and the follower’s installed preflight. It runs under the Windows operator profile and assumes the current shared Windows trust model.

## Operator setup

1. Copy the reviewed `src/dependency-deploy.ts`, `src/landing-worktree.ts`, `src/serve-dependencies.ts` and `src/github-master-ci.ts` from the approved source into a single operator-owned directory outside the checkout and company home. Record their SHA-256 hashes with the reviewed release. Use the existing launcher’s Node and npm and its pinned follower environment. Keep the installed landing preload pair unchanged.
2. Create an ordinary staging directory on the checkout volume, outside the checkout and company home. Keep the bootstrap, config and stage writable only by the operator identity. If Full workers share that identity, the bootstrap provides a fixed operational interface under shared trust. An installation that needs an OS privilege boundary requires a separate identity and qualified paths.
3. Save a JSON config beside the bootstrap. Copy the actual effective port, maximum and optional registry flag from the current launcher. Omit `companies` when the registry is selected by the existing company config. Set `manager` to the local identity authorized to run the restart command and `operator` to the active local human used by normal Serve. Set `operatorLauncher` to the existing operator-owned PowerShell launcher, outside the checkout, home and stage. It must start the same Serve with the same settings and run without prompts under the operator's PowerShell policy.

```json
{
  "checkout": "D:\\Code\\harness",
  "home": "D:\\Code\\harness\\data",
  "staging": "D:\\HeadcountOperator\\dependency-stage",
  "preflight": "D:\\HeadcountOperator\\landing-preflight.ts",
  "manager": "morgan",
  "operator": "manu",
  "operatorLauncher": "D:\\HeadcountOperator\\start-harness.ps1",
  "port": 4780,
  "max": 4
}
```

Adjust these example paths and settings to the real launcher. A nonstandard Serve invocation needs operator qualification. The runner accepts only the canonical follower source, the trusted pinned workflow and a strict fast-forward from the deployed master. This first path supports integrity-pinned npm registry packages without install scripts or project npm configuration. Changes to the installed preflight inputs or the pinned CI workflow use the manual operator path.

## Move the follower into the Serve home

The existing pinned preload can keep deploying with the current launcher and `HARNESS_SERVE_HOME` unset.
Serve uses its own database for process controls and leaves the active follower journal where the old preload
can recover it. Finish any in-flight deployment before switching the journal.

1. Install the reviewed `landing-preflight.ts` and `landing-worktree.ts` together in a new operator-owned
   directory outside the checkout and Git directory. Point the launcher at that copy and set
   `HARNESS_LAND_PREFLIGHT_SHA256` to the reviewed pair. Keep the existing pinned GitHub workflow.
2. For a separate Serve home, stage the registry, auth database, forge configuration, credential directory
   and any Serve-owned pilot custody in the new directory. Use a SQLite backup or a stopped service when
   moving database files. Point the launcher at the new directory with `HARNESS_SERVE_HOME` or
   `--serve-home`. Leave `HARNESS_HOME` pointing to the former home for the first import if needed.
3. On restart, the updated preload guards the new journal. The first boot imports completed deployment
   history and follower state from legacy `harness.db` without changing it. Keep that database with its
   company. A legacy process hold is copied once. The original company pause stays in its company DB and
   can be released there. Verify Serve starts and follow the next deployment in `serve.db`. Once imported, a subsequent
   restart can omit the legacy override. For another home move, carry the authoritative `serve.db` with
   the other Serve files.

An explicit Serve home in follower mode requires the updated preload. Reinstall the standalone dependency
runner from reviewed source before using it with the migrated journal. Supply the selected Serve home
through `HARNESS_SERVE_HOME` when invoking that runner.

## Preview and run

From outside the live checkout, preview the exact intended SHA with the existing operator environment. The preview creates an isolated Git checkout, verifies the master push CI and prints the current base, candidate and lock digest. It leaves Serve running. Recheck the exact SHA if master changes.

```powershell
node D:\HeadcountOperator\dependency-deploy.ts D:\HeadcountOperator\dependency-deploy.json <full-master-sha>
node D:\HeadcountOperator\dependency-deploy.ts D:\HeadcountOperator\dependency-deploy.json <full-master-sha> --apply
```

The second command launches a detached runner and prints the log path. The runner installs and verifies the lock in staging before touching the live dependency tree. It records a blocked follower journal row and requests the old Serve’s graceful restart. The existing restart waiter’s first successor sees the blocked row and exits at preflight. The runner checks the old PID’s fresh clean heartbeat and waits for the old waiter to retire before promoting. It holds the normal Serve and publication leases during promotion, advances source and modules, verifies their match, and uses the normal preflight and follower readiness transition to finish. Look for a `succeeded` journal row for the exact candidate and the expected new listener.

## If the runner stops

- Before the blocked row, the old Serve and dependency tree remain usable. The log records the reason and the isolated stage.
- A blocked row identifies unresolved drain or promotion. Keep the stage and `previous-node_modules` when present. Verify that the runner and old Serve have exited and inspect the recorded base, candidate, stage and previous modules path. If the candidate is checked out with a failing dependency tree, retain that tree separately. Restore the recorded base and its `previous-node_modules` together. Confirm a clean base checkout, verify locked versions and runtime imports, then record the rollback and relaunch with the existing launcher. If either side cannot be matched to the journal, leave the refusal in place for operator reconciliation.
- A `restart_pending` row means the promoted pair verified and successor readiness is outstanding. Both successor launch paths clear `HARNESS_USER` and `HARNESS_SESSION`. If the direct successor exits before readiness and there is no ready listener, the runner tries the normal operator launcher once. If a successor is still alive when readiness times out, check its process and listener before relaunching. The runner keeps the promoted pair and journal for reconciliation if neither launch reaches readiness.
- Never discard a stale stage or release the standalone runner lock while a runner may still be active. The launcher fallback reuses the same deployment and never repeats promotion.
