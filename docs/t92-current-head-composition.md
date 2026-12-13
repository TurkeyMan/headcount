# T-92 retained 6d7 composition checkpoint

This private checkpoint has first parent `6d7a2f0427ee26a16961cbe7470e43ba58dda5e6` (T-94/V-439) and second parent frozen application `f45ab6947b82053b56fe31812e0eb3f6fe515843` (V-435). Their merge base is `7a26b798baf796c54a7f99603f2a16caf0084c78`. It is not a shared landing or current-head clearance: Morgan subsequently reported chat-product merge `eaa4370`; that newer input is not included here and needs a separate exact-source composition. Standalone T59→T91→T1 accepted lineage is also a separately coordinated input, not a duplicate extraction performed here.

## Retained input provenance

V-411 supplies T-90 merge `aafd86179908cdac205e16b9f9408a881562fab1`, parented by `7a26b79` and `910c4a1`. V-442 supplies committed operator host change `5545f9728350a053724684125c9da86772908c85` over `aafd861`; all six package hashes and bundle prerequisites were verified. Host blob `08850ec310fda3ab3614fe3d2f0eb50358e5973d` is identical at `5545f97` and `6d7a2f0`. T-124/V-442 has independent historical source/evidence PASS #600 and owner acceptance. Its sampled path/time-scoped clean-host observation and operator-attributed runtime reports do not establish a permanently clean live worktree or qualify runtime behavior.

V-439 supplies exact `6d7a2f0`, with parents `5545f97` and `ce3d665d5b1be1ff86476702f231d551c5ff82c2`. Its first-parent delta adds model-options and model-picker tests and changes web API/UI. T-90 cost/cache, the committed host network/cache delta and T-94 picker are retained here. No shared repository/config, live host, DB, seed, credentials or service settings were edited. Earlier `5545f97` trial conflicts remain separately retained and were never offered as a landing candidate.

## Three manual conflict resolutions

| Path | Resolution |
| --- | --- |
| `src/host.ts` | Preserve T-92 `context.childEnv(accountEnv(...))`, company/session/token/MCP environment binding and lifecycle/drain/record logic. Add the committed nullish `npm_config_cache` fallback under actual `Turn.home`; never restore global DATA_DIR over the company root. Preserve the same CODEX_NETWORK switch for startup and extra-root turn policy, existing writable-root construction and preceding abort guard. This is source preservation, not a network/native execution test. |
| `src/web.ts` | Preserve T-90 shared sessionRow/cache/resumability/estimate behavior and single-session endpoint plus T-94 model-options route. Add T-1 selection metadata to the shared helper so both staff-session rows and refreshed individual rows preserve the pinned selection. Keep context-scoped records. |
| `src/web/index.html` | Preserve T-94 clickable model-action button/dialog and disabled-no-session behavior. Keep T-1 selected-pinned-model versus next-session-default label predicate; preserve T-90 cache/estimate/asynchronous session-loader and T-92 role model-list UI. |

The portable handoff contains every original conflicted file, index base/ours/theirs blobs and three explicit resolution patches. Its map proves all seven landed-only and 56 incoming-only blobs exact before the documentation addition. Entire DB/records, accepted T-111/T-113/app modules and native/service sources remain exact V-435. Landed edit-line sequences in harness.ts, host.ts and smoke.ts are exact; web.ts and web/index.html have the explicit compositional exceptions above. No whole-file preference was used to discard an input.

## Scoped check evidence

First checked tree `902d2272bd7a93549b63a4a0e5c5370d233e2fbe`: typecheck, smoke43/72tools and application8 passed. The new cross-slice test failed during setup because its two new positions lacked required titles. Original failure/source/argv/exit logs remain retained; this was an ordinary assertion/setup failure, not a capability denial.

Corrected checked tree `4d6e38c41abd10a4b0b27c77181206b5fcb2ed0c` differs only by the two fixture titles. Final typecheck and the new two-home cross-slice HTTP test, codex-cost, session-api-integration, session-ui-integration, model-picker and usage passed. Smoke/application were not needlessly repeated: all product source and those tests are identical across the two trees. The new regression verifies T-1 selection metadata on both session views together with T-90 cache/estimate, T-94 catalogue and per-company record reads with equal session IDs. The model-picker fixture bound its own port18095 successfully; no existing listener was killed, reused or retried. Subsequent changes are this documentation only.

All checks were inspected in-process/VM/disposable SQLite/owned-loopback fixtures. Command metadata records exact staged tree, argv, exit and sanitized HARNESS_HOME/COMPANY/SESSION/TOKEN plus per-home npm cache. No broad npm wrapper, browser process, worker/provider/native/crash/company-open/host-process qualification, denied retry or helper reroute ran. Restarts did not cause duplicate checks. T-112 execution HOLD, T-115/#519 and production authentication/storage/service/recovery/legacy/activation gates remain open. Independent semantic review of this exact checkpoint is still required; prior V-424/V-435 verdicts retain their original input scope.
