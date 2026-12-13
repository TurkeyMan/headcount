# Ticket finalisation: read-only evidence foundation

T-76 is still open for automatic post-merge finalisation. This increment provides
an audit and merge-observation library. It does not schedule cleanup, tick Merged,
change ticket status, delete files/branches, stop processes, expire records, fetch
missing Git objects or alter the Serve follower. A later executor requires its
own reviewed grant and ownership/retention evidence.

## Entry points

- `node src/finalisation-audit.ts manifest.json` prints an artifact audit without
  importing Harness or opening its database. Manifest fields are ticket, owner,
  authoritative repository, optional full reviewedRevision, protectedPaths,
  artifacts (path/kind/owner), and processes (pid/createdAt/owner). Absolute paths
  and a nonempty protected-path list are mandatory. Workdir access is not ownership.
- `observeLocalLanding` binds a supplied unit, review round/attestation IDs, full
  reviewed commit and immutable reference snapshot to an explicit review/landing
  source registration. It checks repository identities, history, exact tips and
  ancestry, then repeats identities/refs to detect observed movement.
- `createGithubPrObserver` reads a pinned GitHub repository ID/name, PR and base
  through bounded public HTTPS GETs. It compares provider master to the registered
  local history, requires the PR head to equal the reviewed commit and the actual
  two-parent merge's second parent, and proves that merge reaches trusted master.
  Provider/reference/master changes during observation make the result stale.
  The provider adapter pins REST 2022-11-28 because 2026-03-10 removed
  merge_commit_sha. Missing fields remain unconfirmed. Each observation has a
  deterministic evidence key for caller-side idempotent logging; no new journal
  or database table is installed here.
  A trusted live current-binding callback is required to recheck the effective
  review/reference state. Without it, or if its source is unavailable, the
  observer returns unconfirmed before contacting the provider.
- `observeRequiredPrUnits` aggregates the supplied required units, each with its
  own frozen company/ticket/round/source/head and optional complete T-84 code-ref
  row/version. It binds the plan to those inputs and observed master SHAs. It does
  not claim that the supplied set is the complete ticket. Duplicate units, empty
  sets, mismatched reports and synthetic results cannot enable inventory.
  Aggregation requires its own live binding reader and checks every supplied
  required unit again after all asynchronous observations finish. A changed
  earlier unit or unavailable current source prevents inventory readiness.

The caller must authenticate source registration, the review verdict/attestation,
and completeness of required units. T-141 review_rounds retains immutable source
packets; T-84 supplies mutable declared pointers. The review which actually covered
an older merged head must be used, rather than a newer unrelated round. A link,
CI PASS or successful deployment alone is not merge evidence. This library has no
live review/DB wiring or persistent observation journal yet.

## Boundaries

Historical ancestry establishes landing, not current behavior after a revert.
Dirty/untracked/ignored files, stashes, extra branches/worktrees, moved tips,
protected-path overlap and missing/ambiguous evidence stop artifact candidacy.
Assume-unchanged, skip-worktree, sparse configuration/rules/index and special
index entries also stop: Git status can hide local edits behind them. Index flags
are never cleared. Caller-supplied manifests are declarations, not proof of
ownership/completeness. T-73 shared/live/data and retained preservation kits,
T-150 session archives, review reports, records and vault evidence remain protected.

All Git inspection shares `git-inspection.ts`: --no-lazy-fetch plus overriding
GIT_NO_LAZY_FETCH=1, no optional locks, disabled fsmonitor/untracked cache and no
replacement objects. Promisor/partial-clone configuration and primary .promisor
pack markers stop. Unsupported Git flags fail closed. Git can otherwise fetch
implicitly during an ordinary missing-object lookup. This is not an exhaustive
alternate-object completeness audit.

The unavailable PR default is retained for callers without a provider. A real
provider failure or unproven squash/rebase binding is actionable unconfirmed.
Provider test injection and the separate synthetic validator are always labelled
synthetic-test-only, productionProviderProof=false and cannot return production
confirmed-historical. No credentials are stored or configured. Public read access
to TurkeyMan/headcount now exists; the original no-remote discovery in V-126 is
historical, not a statement about current deployment.

Every observation has gateAuthority=false and empty actions. Reads are non-atomic:
repeat checks do not eliminate ABA or movement after the final read. Before any
future mutation, revalidate current review/source identity, every artifact's
ownership/files/index/stashes/refs, retention, process identities and quiescence.
Journal partial success; a tag or missing path alone never proves prior cleanup.

## D-103 metadata increment

T-202 round 2 / V-690 defines the separately reviewed metadata contract.
`finalisation_artifact_record`, `finalisation_plan_record`,
`finalisation_observation_record` and `finalisation_metadata_get` expose it through
the ordinary CLI, MCP and HTTP tool entry points. Writes require the ticket's
active assignee, owner or manager; operator assertions additionally require a
manager. Unknown input fields are rejected, including at the outer tool boundary.
Vault and session evidence must exist in the owning company database, and their
ticket association must match when present. Unresolved or foreign-company claims
are rejected rather than retained as validated internal evidence pointers.

Artifacts are declarations, operator metadata assertions or withdrawals. Plans
freeze nominated review rows, exact artifact versions and the entire current
ticket code-reference set. They do not establish complete ticket coverage or
physical ownership. Observations are only `simulated`, `blocked` or `note`.
Every row has immutable `mode=metadata` and `execution_authority=none`; there is
no grant, executor, lifecycle hook or Finalised transition in this increment.

Three append-only tables retain canonical version-1 JSON and domain-separated
SHA-256 hashes. Intact database checks validate encoding, envelopes, event
provenance and company/ticket membership. Immediate transactions capture snapshots
and compare expected predecessors/versions; unique successors and attempt numbers
resolve competing writers. Identical actor/request/body retries are idempotent;
conflicting retries fail. Drift derives stale state without rewriting history.
Simulated observations remain historical metadata even when their plan is current.

`npm run test:finalisation-metadata` exercises model/tool, CLI and HTTP entry
points, raw database constraints, two-process CAS races, rollback, reopen and
side-effect sentinels in retained isolated databases. It never creates or removes
the declared artifact path. Privileged replacement of the schema or validation
function is outside the intact application database boundary.

Execution remains subject to a later authority decision after T-53 provisioning
and T-150 retention exist. T-73 shared/live/data and retained evidence exclusions
remain in force. This increment does not complete T-76.

## Read-only observation verification

`npm run test:finalisation` runs the artifact, local observation, implicit-fetch
and GitHub PR suites with actual local Git fixtures and synthetic provider replies.
The normal landing test discovery also runs these suites. Tests retain fixtures
outside the checkout with before/after hashes. The no-fetch suite retains Trace2
starts and asserts no fetch/transport child, including under inherited permissive
GIT_NO_LAZY_FETCH=0. Concurrent-writer testing changes only an owned fixture ref;
the observer must report drift. No live cleanup is tested or claimed.

The old Windows sandbox required the test-only
`--require ./test/file-backed-child-output.cjs` preload to capture child output.
Normal entry points now run directly with the permitted process capability.
Prior independent foundation reviews: V-103 (hidden index) and V-183 (implicit
fetch). Those verdicts do not approve new PR observation code or an executor.
