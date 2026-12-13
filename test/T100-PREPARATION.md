T-100 shell preparation
=======================

Base: committed 5192f7b07c027de4be8f1ca6a691fe309259dd10 only. Private
ticket/T-100; no shared edits, landing, deployment, restart or production wiring.
Study02 source V-220 and executed visual reference V-224/D-31 govern layout.

shell.js/css owns fixed navigation, contextual sidebar mounts, 40px toolbar and
stable connected #message-pane-host and #view-host. It has no network, draft or
authorization state. setSidebar(view,node) keeps inactive nodes connected/hidden;
update remembers the last route for each view. clearContext removes sidebar nodes
and remembered routes; the approved context adapter must call it with renderer
invalidation before exposing another company. It does not cancel accepted writes.
No registry, company routing, projects schema or configuration is inferred.

mountCompanySelector(root,context,render) from reviewed T-88 cbd9931/V-148 can mount
at shell.companyHost. Its returned cleanup unsubscribes and removes its label.
The context owns select/observe/companies; the shell must never invent company IDs.
T-88 author was consulted C-299; source seam read from retained exact bundle.
Production adapter remains T-92's gate. projectHost is a presentation slot only.

Controller contract: kb:t-102-message-pane-lifecycle-contract. T-102 owns
message-panes.js/css and renderer adapter; T-101 personal-conversations.js/css,
T-103 tickets.js/css, T-104 attention.js/css provide separate entry patches.
Those candidates and combined browser proof remain pending. Existing Decisions
is linked from persistent Attention until T-104 installs the read-only index.
Mine/Discover strong aria-pressed style is ready; actual control wiring is T-101.

Preservation consultations C-300–307:
- T-67 7408e2e: whole-sidebar narrow scrolling; desktop inner team scrolling;
  finished fold/newest order, last identity/model/task meaning retained.
- T-77 ced2d4d+b040d87: modelIcon function/state CSS copied unchanged from reviewed
  source; agents have one model+state icon, humans dot, separate wait button,
  reduced motion, unknown/retired and urgent state cues. T-100 changes row layout.
- T-78 6b47eda: session picker/cache semantics untouched, no cache claims changed.
- T-83 d46450e: row preserves action guard and moreButton; body-mounted Rename
  and custom-name API remain later reviewed-candidate integration. p.name_custom
  prevents compacting explicit custom names; full identity is in native details.
- T-84 4482330: ticket rendering/editor untouched; list moved, safe refs preserved.
- T-86/T-95 4d0099f/V-219: draft/chat helpers untouched. Combined adapter must use
  stable dm/conv/session keys, company scope, origin writes and stale-read guards.
- T-94 ce3d665/V-243: detail/model dialog untouched; keep native body dialog,
  session binding and draft/error lifecycle when integrating.

Module compatibility: no HTML inline event attributes/javascript URLs/eval or
implicit window function references in baseline; helpers precede bottom startup.
All handlers use closures/addEventListener. Inline module syntax and exact HTTP
asset/MIME allowlist checked. Browser proof is required for actual initialization,
dialog focus, selected states, search, retirement and contextual list navigation.

Checks: node test/shell-http.ts (throwaway HARNESS_HOME), typecheck, 35 smoke,
node --check shell.js and extracted inline module; fixture is self-contained,
static JSON, refuses mutations, no live API/DB/provider. Browser kit must run only
in a separately permitted helper environment, once; denial ends attempts.

Outstanding: combine T-101/102/103/104 adapters, rebase on actual reviewed landed
T-7/relevant UI candidates, rerun combined desktop/narrow checks and independent
review before owner integration. Clean-master checks cannot prove integrated
preservation. No touch hardware or production/company authorization proof claimed.
