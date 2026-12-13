# T-92 composition onto landed baseline

This isolated candidate composes landed `7a26b798baf796c54a7f99603f2a16caf0084c78` (V-401, tree `972b7ab2174019a63e30eb7ae69e84b03ceb282c`) as first parent with retained T-92 `a96a8493d027224cd5d34e94b51ad19be5f22bc2` (V-361) as second parent. The exact merge base is reviewed T-7 `c3c835a7ac9209afe9e13a2ab345c69509379ff8`.

The landed ancestry includes T-110 `a4c676e`, T-114 `18a2744`, T-116 `084e4de`, then T-65 `7a26b79`. T-114 notice wording is already landed and was not replayed. This supersedes earlier T-92 documentation that described a pending standalone T-114 application.

| Overlap | Preserved composition |
| --- | --- |
| `src/harness.ts` | Landed session pagination/summary, progress attribution/dedup/subscriptions and rest-category normalization/weekly totals; T-92 context roots, worker selection and Session ended_at/switch_json/active_prompt union |
| `src/host.ts` | Landed notice continuation, progress and waiting instructions; T-92 prompt/notice claim transactions, pending steer, tracked drain/clean marker, recordsFor(context) and child environment |
| `src/tools.ts` | Landed status/session/rest APIs plus T-92 record context and lifecycle imports |
| `src/web/index.html` | Landed stoppages renderer plus T-92 worker-model UI |
| `test/smoke.ts` | Expectations for both landed APIs and T-92 behavior |

Git found no textual conflicts. The automatic staged tree before documentation updates was `4c7bec155e3c879f507e383727a1d39ffe22e852`. The retained ancestry/file-overlap map verifies all five landed-only files are exact landed blobs and all 52 incoming-only files are exact V-361 blobs. Added/deleted line sequences from every landed overlap delta are exactly preserved in the merged code. In particular, the entire `src/db.ts` blob remains exact V-361, including the T-91 constructor transaction and four added migrations. All eight accepted T-111/T-113 module/test/doc blobs remain unchanged. Manual changes after the automatic merge are documentation only; there is no manual code conflict-resolution patch. Semantic preservation still requires independent review.

Ordinary checks ran once on the automatic source tree with process-local HARNESS_HOME pointing only to an owned synthetic location and inherited HARNESS_COMPANY/SESSION/TOKEN cleared. Typecheck passed. Model-free notice10, status, combined-progress, sessions-throughput and smoke42/72tools passed; these exercise in-process records and disposable SQLite, with smoke's private HTTP fixture and maxConcurrent=0 host checks. The separately inspected transport loopback-HTTP seven groups and bootstrap 44 groups also passed against the combined source. Original command/environment/exit metadata and raw logs are retained in the portable handoff. Transport/bootstrap fixture directories are retained, and earlier untracked fixture state was untouched. Documentation-only updates afterward do not alter the checked executable files.

No T-112/native/provider/crash/company-open/host-process qualification, denied-operation retry or helper reroute was run. The npm test wrapper was deliberately not invoked because it includes tests outside this check scope. T-112's execution HOLD remains in effect. The accepted source/retained-evidence verdicts in `t92-qualification-evidence.md` retain their original scope; T-115/#519 and production authentication, storage, service/credential isolation, recovery, legacy enforcement and activation gates remain separate and open. This is an isolated candidate, not a shared merge, restart, migration or deployment.
