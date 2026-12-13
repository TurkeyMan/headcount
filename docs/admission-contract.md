# T-89 admission fixture contract

Scope approved by Riley and epic lead in C-214, 12 December 2026. This pure module is a fixture contract, with no production adapter, schema, host integration, account migration or live activation. Base: 5192f7b07c027de4be8f1ca6a691fe309259dd10.

`AdmissionAuthority` uses `AdmissionStore.transaction` for every transition. A production store must serialize all queues in one global namespace, atomically validate the fence and authoritative policy snapshot, roll back exceptions and durably commit before returning. No caller may mutate stored references. The fixture store copies state and commits synchronously; JSON roundtrip tests simulate retained state, not crash-safe storage or competing OS processes.

`claim(uniqueHostIncarnation, priorOwnerExitProof?)` acquires the store epoch. A second caller, even with the same owner string, is refused without trusted prior-owner termination evidence. Takeover retains every occupied reservation. All other mutators require that exact owner and epoch. Proofs are trusted supervisor/adapter inputs, never values supplied by an agent or inferred from timeouts. A dead owner's lease expiry, stale heartbeat or PID lookup is insufficient proof.

`enqueue(fence, {company, request, account})` accepts the already selected/pinned local account. It gates explicit choices identically. Company plus request is the idempotency key; conflicting account reuse fails. Completed request IDs remain tombstoned; a new turn needs a new request ID. Queue heads are FIFO within each company; eligible companies alternate in sorted circular order. A blocked head waits while another eligible company may proceed. Cancellation applies to reservations; queued request removal and tombstone compaction are future API work.

`admit(fence, at)` reserves one slot against the global cap, company cap and canonical sign-in concurrency cap in the same transaction. `prepareStart(fence, reservation, at)` rechecks all caps, fence, identity, quota and hold in one authoritative snapshot, persists `starting`, and returns a child incarnation token. Time must come from the trusted authority clock; the production adapter must prevent clock rollback from reviving stale quota. Returned records are copies.

The trusted injected policy maps `(company, local account)` to canonical sign-in IDs. T-1 provides no canonical identity; profile IDs and observed emails cannot establish independence. Missing identity is denied entirely. Identity remapping for an occupied reservation is rejected; removing quota denies future starts without erasing reservations. Other aliases are trusted mapping input, so completeness/provenance is a production obligation. Each sign-in has one authoritative quota/hold record. Every nonempty usage window must be known and below 100%, fresh and not future-dated. Windows are never summed, and reset timestamps do not manufacture refreshed headroom. Hold deadlines and sign-in concurrency apply to every alias. Positive remaining percentage is eligibility, not a promise that the next turn will fit the remaining token budget. Reserve count is a concurrency hold, not estimated usage accounting.

Transitions:

| From | Operation / required evidence | To |
| --- | --- | --- |
| queued | admit and current eligibility | reserved |
| reserved | prepareStart and current eligibility | starting |
| reserved | cancel, no start intent issued | released |
| starting | exact incarnation reported running | running |
| starting | exact incarnation terminal exit or never-started proof | released |
| running | exact incarnation exit proof | released |
| released | duplicate terminal release/cancel | released |

An unknown outcome, failed RPC, crash, elapsed timeout or cap reduction never releases starting/running capacity. A failed runtime start needs positive never-started proof; a caught exception alone is insufficient. Restart retains reserved, starting and running states. A recovered reserved slot can be cancelled because no start intent existed. Tombstones and monotonic sequence/epoch must survive restart. A caller may not invoke `prepareStart` twice to retry a spawn: ambiguous starts go through reconciliation.

Production integration remains separate: exclusive host ownership enforced against another live host; a durable transactional store with authoritative identity/quota ingestion; supervisor fencing that prevents an old owner from spawning after takeover; binding the reservation/incarnation token to the actual child creation, exit and never-started evidence; ordered pin/admit/start/release with company context; shutdown/recovery integration with T-66/T-55/T-7; and actual two-home process/crash tests. The interval between reducer commit and OS process start is unresolved by an epoch alone. In particular, after `prepareStart` the supervisor must enforce fencing and policy/start ordering; a policy update cannot magically retract an already issued start intent. No live safety or launch approval follows from these fixtures.

Verification: `node --disable-warning=ExperimentalWarning test/admission.ts` runs nine synthetic groups. Tests cover logical simultaneous homes, explicit accounts, aliases, holds, missing/stale/unknown/overlapping quota, fair queues, cap reduction, start revalidation, failed starts, duplicate release, retained restart states, same-owner/competing-owner denial and stale fence rejection for every mutator. `npm run typecheck`, `npm test`, and `git diff --check` are required independently. No provider or live child is invoked.
