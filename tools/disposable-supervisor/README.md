# D-32 disposable service-isolation prototype

This source implements a disconnected service boundary and new ctypes native adapter. It does not install a service, provision ACLs, access credentials/providers/live DBs or enable a second active company. A synthetic scheduler capability is explicitly injected; there is no public proof endpoint or listener. Current same-user tokens are a protocol fixture, not enforced Windows service isolation. Copied provider credentials are NOT assumed contained.

The service consumes T-89 `starting` intents in the approved disposable SQLite format. It does not duplicate T-1 ranking or T-89 admission/fairness. Only the service owns handles, reads native terminal evidence and atomically journals proof with reservation release. It validates metadata/file identity/current fence/full state, aliases/quota/holds/caps before creation and again before resume. A durable attempted marker commits before entering native creation; it survives native errors and prevents replay after same-owner reconstruction or authority takeover. A retained intent without evidence must match the current T-89 epoch before its first attempt. Durable binding precedes resume; resume acknowledgement and running state commit afterward. Any ambiguity freezes new launches and retains starting/running capacity. A restarted instance cannot reconstruct handles from PID/journal or respawn an existing binding. No never-started proof is inferred or minted by this prototype.

`win32_boundary.py` derives its ctypes layouts and kernel32 APIs from T-98 V-229 qualification.py SHA256 `86638BB4ABD40E2C93695B22B0D10C9529BB7C87B26D55F8A2A3E54A75134CAD`. Changes include explicit Unicode synthetic child environment, encapsulated retained handles, per-reservation jobs plus runner cleanup job, same-process mutex reentrancy prevention, restricted synthetic-only argv, and exact-handle identity plus empty private job check. The new ABI/environment/handle/cleanup paths require their own process qualification; V-229 does not prove them. There is no C++ result or production Python runtime commitment.

## Executed local checks

Python3.13 pure tests use a test double, never import the native module or spawn:

```
python -m unittest discover -s tools/disposable-supervisor -p test_service.py -v
python -m py_compile tools/disposable-supervisor/service_core.py tools/disposable-supervisor/win32_boundary.py tools/disposable-supervisor/probe.py tools/disposable-supervisor/test_service.py
```

25 groups pass, including failed attempt-journal commit, stale restore/reconstruction denial, live same-inode history rollback, failed initialization and owner loss, close/reuse, existing/alias paths and a concurrent exclusive-creation race. Authentication/company pin, proof rollback, quota/holds/caps, native ambiguity and clock/store failures remain covered. These prove protocol/SQLite behavior only. Test directories inherit the session sandbox ACL; Python3.13 mode700 mkdtemp directories were unsuitable for inner file creation in this sandbox and were replaced with fresh default-ACL home-local fixture directories. Windows SQLite prevents renaming an open DB, so the loss fixture disconnects first. No fixture success is claimed for live ACLs or copied credentials.

## D-39 fresh enrollment and barred reconstruction

T-112 reproduced T-115 against the earlier V-303: restoring a pre-attempt DB and reconstructing Service could create a second child for the same incarnation. A marker restored with its DB cannot prove freshness. Prior bounded process PASS did not cover this case.

`Service(path,...)` now always rejects reconstruction without opening or altering the store. Trusted fixture setup must use `Service.create_disposable(path,generation,registry_revision,owner,native,clients,initial_state,clock=None)`. It consumes a process-lifetime, one-use live-owner enrollment before initialization, rejects noncanonical/aliased parents and existing final targets, and exclusively creates a new authority. Failed initialization leaves partial files and burns enrollment; close/owner loss never allows that owner to retry with another path. There is no caller `fresh=true`, recovered enrollment, backup-based generation reset or reconciliation endpoint. A still-live service retains handles and records in-memory evidence continuity; rollback/deletion of its expected evidence freezes operations. This memory is neither durable nor restored.

Explicit creation is for new disposable fixtures only. It is not a production freshness oracle, anti-rollback solution or authorization to replace a lost authority with a new empty store. Recovered/restored admission, surviving-child reconciliation and any independent durable trust authority remain unresolved production gates. The changed API, constructor denial and actual-child stale-restore regression require fresh independent source/process review; no prior native PASS qualifies this revision.

## Permitted helper command — NOT RUN locally

Morgan's permitted helper should copy this exact artifact to a fresh disposable home and run once from this directory on Windows/Python3.13 x64:

```
python probe.py --permitted-native-run output-new
```

The output directory must not exist and must be under the current artifact directory. No dependency download, Node launcher, provider command, credential or service install is used. The command is separate native qualification, not a retry of denied Node child fixtures. Record Python/OS version, source hashes, stdout/stderr/exit and result.json. On capability denial stop; no retry or alternate launcher.

Expected bounded assertions: duplicate local/native independent coordinator denied; unauthenticated scheduler denied; alpha child's environment pinned; start replay creates no extra child; exited root with a held descendant retains occupancy; after test release the root HANDLE signals and private job empties, then evidence+release commit idempotently. Native children are born into a noninherited cleanup job in the CreateProcess attribute list. Finally terminates only that owned job, requires signalled retained roots and empty membership, closes handles, then releases the mutex. No PID/name scans, broad kill or production process access. If cleanup cannot be proven, report failure/uncertainty; never turn the timeout into exit evidence. Existing directories are rejected before process creation.

Independent native/process review remains required. This initial probe does not qualify crash-in-kernel timing, all failure cleanup paths, all descendant behavior, cross-user/session ACLs, authenticated IPC, provider runtime/job compatibility or credential isolation. Final process helper kit must also run the combined Node child/startup/T-7/T-66 suites separately on their permitted surface.

## Provisioning and distribution proposal (unapproved)

Preferred production boundary: dedicated noninteractive service identity; private authority/evidence/config paths and credential material restricted to that identity; authenticated caller operations with principal/company authorization; no caller receives terminal proof or credential-bearing direct launch. Preserve current account IDs/history; canonical mapping references the original rows. Remove legacy identity's access/restart paths only through separately authorized operator actions. Previously copied tokens/administrator access require explicit owner/provider decisions: local ACLs cannot revoke them.

Owner decisions needed: actual service identity and logon rights; coordinator root; registry/admin write authority; canonical account/principal mapping; restrictive directory/Global mutex/IPC DACLs; object precreation policy; approved IPC client/server authentication; credential rotation/revocation strategy; exact provider/job compatibility; native language/toolchain/signing/distribution. The current proposal is reviewed C++ x64 source plus pinned MSVC/Windows SDK and binary/source hashes, with no compiler install in this task. If Python is chosen later, interpreter/dependency provenance and deployment require their own explicit approval. No choice is silently imposed here.

Provision only after review: retain old source/config/helper hashes; quiesce admission and every identified legacy launcher; back up authority/registry/evidence/company data consistently with uncertainty intact; rehearse restore; apply reviewed identity/ACL/launcher manifest; verify denied legacy access and authenticated service-only spawn; then request separately authorized activation. Rollback stops admission, reconciles or retains every slot/tree, preserves evidence, and restores only a compatible reviewed helper/config. Never reset the store or launch old credential-bearing hosts as fallback.

Operational alternative (not selected/approved): closed inventory of all users/sessions/services/tasks/startup/watchdogs/checkouts and copied credential paths; quiescence with identity-bound child proof; disabled automatic restart/access; one approved launcher; continuous unexpected-launch detection freezing admission. Inventory scans alone cannot prevent a race or prove completeness. Owner/human must explicitly accept residual bypass risk; D-32 selects enforced service isolation design instead. No operational waiver is assumed.
