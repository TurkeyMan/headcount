# Reviewed T1 dependency composition

Private source composition first parent dcbc46d959b3d3a513ef10f9d09a3d2cd4184a87/V458, second parent4a05f7288c1cb2003c022f809d72e3c91751525a/V473; common baseeaa43703036275bdb6484daff9810d6ee8fbca76. The first parent is independently reviewed T59→T91→T1 input, not a claim of landing or latest whole-live-tree approval. Original stopped merge V475 preserves all conflict/stage bytes.

Ten overlap paths: package.json, src/db.ts, src/harness.ts, src/host.ts, src/tools.ts, src/web.ts, src/web/index.html, src/worker-selection.ts, test/db-startup.ts, test/worker-selection.ts. Five conflicted; the other five were automatically composed and still require semantic preservation review.

| Conflict | Exact author recommendation applied |
| --- | --- |
| package.json | V478 exact stage3 retains smoke→startup→worker-selection→T66 shutdown script. This is not authorization to run the broad script. |
| test/worker-selection.ts | V478 exact stage2 keeps T1/T7 explicit queued switch, token-based no-SDK resume and fresh-session selection/cache/resumability/switching metadata checks. Its four post-open allocation connections remain distinct from startup contention. |
| src/host.ts | V478 incoming explanatory comment only; combined executable code unchanged. |
| src/db.ts | V479 keeps T59 complete account_id_sequence/history/pending+handover high-water seed and transactional insertAccount; T92 context/default constructor prefix, active_prompt/claimed_session; single worker_models/switch_json migrations inside existing T91 outer transaction. |
| test/db-startup.ts | V479 exact stage3 combined startup10, retaining rollback/idempotence/account-ID preservation checks; no startup test run inferred from source copying. |

T92 verified original raw conflict/stage bytes, all V478 output hashes and V479 normalized LF output hashes before copying/staging. V479 DB LFsha e48ce980fafcade6f4e2731dfc7817abf779732711168f12165fa04e50b7cbc5; startup LFsha4bf11b3a746f499d3364e9bb4374266568afb759ee2d231840a70d3636bf3b57. Independent initializer proposal source review PASS C250 does not replace final combined review. V475 preserves original conflicts; retained preservation inventory/patches must accompany final exact candidate.

The reviewed D54/V471 resources and V473 management adapters remain source inputs. T100 owns normal selector/management/index/assets; T102 owns unknown-outcome UI. No renderer/default mount or production identity is added by this merge. First-provider startup still requires all-entry authority/supervisor wiring; usage probes are also provider launches. Riley confirms same canonical-sign-in hold/cap/global capacity and explicit probe accounting; unknown/stale admission denies probing. No bootstrap bypass is inferred.

Current human correction/layout D55/D56: BeautifulCode/beautifulcode, OpenWatt/openwatt, roots D:/Companies/beautifulcode and D:/Companies/openwatt; Headcount root D:/Companies/headcount has pending app/coordinator role/audience confirmation, not a third runtime. Dispatch disabled. No live provisioning, principal/grants, activation, shared refs, service/credentials/ACL changes or restart. Frozen prior artifacts retain their historical names/roots. T112 execution HOLD/#519 and production recovery/legacy fencing remain open.
