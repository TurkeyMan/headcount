# Worker pull request links

The active worker ticket's declared T84 `pr_url` references supply link targets,
not status or observation authority. One reference opens in a separate tab with
`noopener noreferrer`. Multiple distinct PRs open a chooser; no latest/applicable
PR is guessed. Unsafe URLs are omitted. Stale or unavailable metadata retains a
neutral usable link. Accessible text includes state and observation age. Static
Primer Octicons replace info/wait glyphs while keeping their existing actions.
The MIT license and pinned upstream source are retained in third_party/octicons.

Ordinary startup does not construct a network observer or register a repository.
`startWeb` accepts an optional trusted `prStatuses` instance. The host owns one
`createPrStatusCache`, shares it across its web surfaces and disposes it on shutdown.
State requests batch/deduplicate active-ticket references outside row rendering.
There are no browser GitHub requests, per-row timers, registration endpoints,
ambient credential reads, database migrations or background worker dispatch.

The explicit cache registration pins company ID, owner/name, numeric repository ID
and CI identity. Keys include company, repository ID and PR number. Defaults:
256 entries,64 queued observations,2 concurrent observations,60-second freshness
and60-second error backoff. Queue/entry bounds and generation checks suppress late
results. New observed head/base/preview identity immediately drops old CI. Errors,
unknown scope or expiry project neutral state without raw errors or metadata.
Only URL/number/state/age_seconds/stale reach the browser.

The optional read-only client fixes api.github.com, public GET, redirect:error and
no credentials. It verifies public repository ID/full name before PR reads. Bounds:
60 requests/minute shared across observations,2 concurrent requests,12 requests per
observation,15 seconds total,5 seconds per request and256KiB per response. Oversized
or rejected bodies are cancelled; there is no automatic retry. REST2022-11-28 is
pinned for preview merge SHA compatibility with the consulted T76 transport.

A failed-CI display requires current PR/head-repo/head SHA H, base B and mergeable
preview M; exact commit parents[B,H]; approved workflow blob at M; newest matching
PR-associated workflow/attempt; exact required job/check/App/suite; and check SHA M.
The PR tuple and newest attempt are rechecked before publishing failure. H-only
check metadata is insufficient to prove preview checkout: it stays Open/neutral.
This version does not download checkout logs to upgrade that evidence. Unknown,
queued/newer attempts, workflow changes or conflicting metadata never show failure.
This display grants no merge, deployment, command or company-read authority.

D101 permits isolated preparation only for the Harness development company and
public TurkeyMan/headcount repository1494069525. Required CI identity consulted in
C679: workflow452088994, `.github/workflows/full-suite.yml`, approved blob
8d6d00ba328c5014e7c4ab34951e316b610d7c07, job `Linux landing suite`, Actions App15368.
Live configuration/observation remains OFF. Before activation the exact trusted
company binding and scoped client/cache behavior must pass independent review.
No wildcard/default-company registration or URL-derived authorization is supplied.

Checks: `node --test test/pr-status.ts`, `node test/pr-status-http.ts`, typecheck and
served asset imports. Tests use synthetic API evidence; they do not prove real CI.
`node test/browser/pr-status.mjs <output>` explicitly starts only owned Chromium
and disposable normal-entry HTTP/DB fixtures with injected observations. GitHub
link navigation is intercepted into synthetic pages. It covers1440/390 states,
keyboard/touch new-tab behavior, chooser/Escape/refresh focus, route cancellation,
existing info/wait actions and distinct row hit areas. No provider or Host starts.
Early driver attempts retained the mistaken assumption that mobile drawer stays
open after an anchor/Escape; corrected waits preserve existing shell behavior.
