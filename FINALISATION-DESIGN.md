# T-76 finalisation foundation and proposed next phase

Phase one is read-only. `node src/finalisation-audit.ts manifest.json` prints JSON;
it does not open the Harness DB, fetch, move refs, stop processes, delete files,
tick checks, or change ticket status. No daemon wiring is installed. All output
is a proposal for human review. `finalised` is always false and `actions` empty.

All Git inspection now passes through `src/git-inspection.ts`, using both
`--no-lazy-fetch` and `GIT_NO_LAZY_FETCH=1` before any metadata/object command.
This overrides an inherited permissive setting. Promisor remote configuration,
partial-clone extension and `.promisor` pack markers stop inspection, including
stale/false configuration markers. An unsupported Git flag also fails closed.
Ordinary read commands can otherwise lazily fetch missing objects, so omitting
an explicit fetch command is insufficient. See [Git's no-lazy-fetch option](https://git-scm.com/docs/git#Documentation/git.txt---no-lazy-fetch).
`test/no-lazy-fetch.ts` retains real local-file missing-R promisor fixtures and
GIT_TRACE2_EVENT logs. It requires no fetch/transport child, verifies every
inspection start includes the no-lazy-fetch guard, and compares every repository
file hash before/after. It also directly probes the guarded missing-object lookup
behind the conservative partial-clone gate. Run with the same test-only Windows
file-backed-output preload. No network endpoint/credential is used.

## Approved read-only observation expansion

Morgan C-158 approved the isolated plan in
`kb:t-76-minimal-read-only-observation-plan-and-source-discovery`; Riley C-157
confirmed its boundaries. `src/landing-observation.ts` adds library adapters
without DB, host scheduling, credentials, ref writes or cleanup. Inputs bind unit,
review round/attestation IDs, full R and complete immutable T-84 reference
snapshot/version. The caller supplies separately approved source registrations;
the library checks identity but does not authenticate registration or attestations.
There is no live T-84 storage integration in this artifact.

The local adapter requires one explicit mapping of review and landing root,
git-dir and common-dir identities. Full branch/base refs are mandatory. It
verifies R exists at the landing source, checks ancestry, then repeats identity
and ref observations to report concurrent drift. Missing R in an unpublished
clone remains `commit_unavailable`. A successful `confirmed-historical` result
does not establish cleanliness, current behavior or gate authority. The existing
artifact audit and later separately approved finalisation must still run.

`observePullRequest` always returns actionable `provider_unavailable` (or review
binding failure): no provider client or production injection exists. The separate
`validateSyntheticPullRequestEvidence` entry point labels every result
`synthetic-test-only`, carries `productionProviderProof: false` and can only yield
`synthetic-would-confirm-historical`, never `confirmed-historical`. Fixture
assumptions do not prove a real provider can bind reviewed head to merged event.
Both workflows remain in full T-76 scope. All outputs have `gateAuthority: false`
and empty actions; no Merged tick, schedule or automatic done is implemented.

Actual discovery V-126: shared common-dir is readable at D:/Code/harness/.git,
master 5192f7b, no remotes; T-76 branch and 5e873d3 object are absent. Morgan
confirmed there is no project PR/repository pointer or approved daemon credential
boundary. Do not configure credentials or infer access from installed gh/app tools.

Run `node --require ./test/file-backed-child-output.cjs test/landing-observation.ts`
in the Windows sandbox. It retains real local-repo fixtures and every file's
before/after SHA-256, including refs/index/object files. Cases include two-clone
invisibility, explicit registration/identity/base failures, ordinary ancestry,
reverted behavior and moved review tips. A test-only concurrent writer moves a
throwaway ref after ancestry: output must stop with `source_drift`, with only
the injected writer's expected ref/reflog bytes changed. Synthetic PR fixtures
cover access/offline/rate limit, identity/base/head drift, stale/future evidence,
closed/test/queued states, missing/unreachable result and unproven squash/rebase
binding. No fixture deletion. Typecheck is required. Existing audit regression
and 35-smoke evidence remain in V-100/V-93 respectively; this expansion changes
no existing source files or host integration.

Manifest fields (paths must be absolute and exist):

```json
{
  "ticket": "T-76",
  "owner": "@morgan",
  "repository": "<authoritative local repository>",
  "reviewedRevision": "<full reviewed commit SHA; omit for legacy audit>",
  "protectedPaths": ["<shared tree>", "<other tickets' homes>", "<vault evidence>"],
  "artifacts": [{"path": "<isolated repo root>", "kind": "repository", "owner": "T-76"}],
  "processes": [{"pid": 1234, "createdAt": "<OS process creation time>", "owner": "T-76"}]
}
```

Artifact kinds also include helper, temporary and evidence. These are inventoried
but always retained pending a separate lifecycle decision. Workdirs grant write
access; they do not establish ownership. The manifest is an explicitly supplied
inventory, not proof of completeness. Owner and process fields are declarations,
not authenticated ownership. Missing artifacts stop; this phase does not infer
successful prior deletion from a missing path or tag.

Only `merge-base --is-ancestor R refs/heads/master` in the authoritative repo
establishes historical landing. R must resolve to that exact full commit ID.
Missing R, shallow history, replacement refs, grafts, missing refs, failed Git
commands and non-ancestor R stop. Reverted commits remain historical ancestors;
the report explicitly does not establish current content or detect all reverts.
There is no patch-equivalence or message heuristic that authorises cleanup.

Each repository root reports tip, branch, porcelain status (including untracked
and ignored files), stash list, local branches and worktrees. Read-only index
inspection stops on assume-unchanged, skip-worktree, sparse checkout/index
configuration or rules, and special sparse/unmerged/submodule entries. Git status
alone can conceal dirty bytes behind index flags. Flags are never cleared and
the index is never refreshed by this audit. Moved tip, wrong
branch, extra branches/worktrees, dirty/stashed/ignored work and protected-path
overlap stop. Symlinks/junctions are resolved for path comparisons. A clean row
is only a candidate for a reviewed plan. Git has bounded time/output and uses
no optional locks; the audit can observe concurrent drift, so its output can
never be used later as permission to delete. No race-free snapshot is claimed.

## Boundaries agreed with Morgan and Riley

C-157/C-158 authorise only the isolated audit and dry-run foundation. C-105 v6
is a proposal. T-52 human/delegate merge policy and T-53 provisioning remain
unimplemented, so this phase changes neither. T-73 owns reconciliation; exclude
the shared `D:\Code\harness` (including ignored data), S-109-coder-t73, its
ticket/T-7 candidate and all V-69/V-78/V-85/integrated preservation kits. A clean
candidate does not prove landing or preservation. Vault evidence is retained.

## Concrete schema/host proposal — NOT implemented or approved

1. Add `ticket_finalisation` keyed by ticket_id: repository, branch,
   reviewed_sha, reviewed_by, reviewed_at, manifest_json, manifest_version,
   observed_master_sha, observed_at, state, reason, retry_at, attempts,
   last_notice_key. State is pending-review / waiting-landing / needs-decision /
   ready-for-plan / finalising / finalised / retry. Keep ticket status review
   until existing merge authority and every finalisation item are satisfied.
2. Add `ticket_finalisation_artifacts` keyed by ticket_id + canonical path:
   kind, ownership source, reviewed_sha, state, evidence_ref, last_error. Add
   `owned_processes` with session_id, ticket_id, pid, creation_time, parent
   identity; never infer ownership by substring or PID alone. Record spawn and
   descendant identities; absent ownership means report a lock, never kill it.
3. Inspect the repository, bind its canonical identity/branch/tip to the review
   request, then revalidate around the DB update. Git inspection and DB writes
   cannot be atomic together. Persist full R and manifest with that round, and
   require the reviewer to attest which R was actually reviewed. Drift invalidates
   the round and requires re-request. Legacy records need owner confirmation;
   never backfill R from today's tip automatically. Reviewers see the exact R.
4. Host startup and a non-blocking scheduled scan every two minutes read master
   in the registered authoritative repository (not a worker's stale clone).
   **Unresolved detection contract:** local polling observes terminals/IDEs
   updating the same Git common-dir, but cannot see unpublished merges in other
   clones. Register a canonical landing source identity. For approved published
   upstreams, a separately reviewed dedicated audit mirror plus bounded fetch
   could observe that source without mutating shared/live refs. Unpublished
   unregistered-clone merges remain unobservable/unconfirmed. No universal
   cross-clone detection claim is made and no fetch exists in this foundation.
   Fetch failure, stale source and unavailable commits must remain unconfirmed;
   no remote is assumed authoritative. C-105 proposal v7 records this correction.
   Bind inspected artifact root, git-dir and common-dir identities as well as
   source/tip; paths alone cannot establish isolated clone/worktree ownership.
   Protected paths and process provenance must come from trusted host records,
   never from an untrusted manifest alone. After ancestry,
   emit actor_id NULL with payload actor_kind=host, R, master SHA and commit
   author. Check every event consumer tolerates NULL actor before adopting it;
   observer identity is distinct from commit author. Deduplicate on
   ticket/R/master/reason. Notify owner only; do not
   impersonate the merger. No automatic Merged tick until policy is approved.
5. An approved per-artifact execution plan must bind ticket, R, manifest version,
   canonical paths and expected tips. Acquire lifecycle lock/quiescence,
   revalidate paths, history, tip, every tracked/untracked/ignored file, stash,
   extra refs/worktrees and process identities immediately before mutation.
   Protect any live/shared/data/evidence path regardless of manifest claims.
   Check all preconditions before making any mutation. On uncertainty stop.
6. If allowed by policy: create `landed/T-n` exactly at R, refusing conflicting
   tags; verify it remains reachable in the authoritative repository; stop only
   owned process identities; remove only approved isolated artifacts; delete
   only the expected branch tip. Journal each successful step. Removal failure
   is partial finalisation, never success; rerun verifies retained tag and journal
   before treating a missing artifact as done. Rollback refs from the tag;
   dirty artifacts are preserved intact and need a new decision, not a bundle
   substituted for permission. Confirm/discard tools are separately authorised
   owner/human operations with evidence and actor recorded.
7. Existing item gate adds Finalised; only lifecycle completion may tick it.
   Preserve human merge policy from T-52. The host may transition to done only
   after approved authority and all other checks. UI lists Landed, not finalised
   with reason, age, paths and recovery instructions; transient retry intervals
   2m/10m/1h/daily, decision blockers wait. One owner notice per new blocker.

Four policy decisions remain: host observation ticking Merged; deploy worktree
separation; landed tag retention; vault retention. Schema, host insertion points,
gate authority and execution plan need Riley/Morgan review before implementation.
Tests must use throwaway repos/home/DB and retained fixtures; never the live tree.

## Verification

`node test/finalisation.ts` exercises real local Git repos. In the managed Windows
sandbox, child pipe creation returns EPERM; use the explicitly test-only preload
`node --require ./test/file-backed-child-output.cjs test/finalisation.ts` to retain
child output in regular temp files. Production Git invocation is unchanged.
Scenarios cover normal ancestry, identical-content squash rejection, revert
history, moved tips, dirty/untracked/ignored/stashed files, protected/missing
paths, extra worktrees/branches, missing R and retained evidence/processes. Hidden
dirty bytes behind assume-unchanged/skip-worktree and sparse/index states have
actual-Git regressions asserting unchanged index bytes, refs and local work. The
normal audit asserts unchanged refs, index bytes and status. All fixtures stay
on disk for inspection. Typecheck and existing smoke tests are also required.
