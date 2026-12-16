# Deploying package updates

Serve follows GitHub master. A merge that leaves `package-lock.json` alone deploys by itself once CI passes. A merge that changes it installs third-party code, so Serve holds it and tells managers once.

## Approve an update

```
harness host_deploy
harness host_deploy dry_run=false commit=<full commit from the preview>
```

The preview lists the package changes and the turns a restart would interrupt. Agents use the same `host_deploy` tool; it needs management rights. Approval covers the lock file's content: later merges that keep the same lock deploy under it, and a different lock needs a new approval.

## What happens

1. The running Serve checks out the approved commit in `.<checkout>-update`, beside the checkout and on the same volume. It runs `npm ci --ignore-scripts` there and verifies versions and imports. Only integrity-pinned packages from the npm registry are accepted, and a project `.npmrc` is refused.
2. Serve restarts in the usual way. The restart waiter holds the old Serve's command line and environment, so the replacement starts as the same operator with the same settings. The approving manager's identity is not used.
3. After the old Serve exits, the waiter takes Serve's startup locks, copies the database, swaps `node_modules`, moves master to the new commit and starts the replacement.
4. The replacement records the deployment as succeeded once its listener and follower are running. The waiter then removes the stage and the database copy.

## When an update fails

A failure while staging leaves Serve running and untouched. If the swap fails, or the replacement exits or is not ready within two minutes, the waiter stops it, restores the previous source and packages and starts the previous version. Managers get an urgent alert with the reason, and the update is not tried again until a manager approves it again.

The database is not rewound, because that would drop work recorded since the swap. The copy from before the update stays at `harness.before-update.db` in the company home until the next update. Keep migrations readable by the previous version.

If the previous version cannot be restored, the deployment is marked `blocked`, the stage is kept and Serve stays down for the operator. `logs/host-serve.out.log` has the details. If the machine stops during the swap, start Serve with the normal launcher: preflight keeps the old source, or finishes starting the new one if both parts were already in place. Should `node_modules` be missing, move `previous-node_modules` back from the stage first.
