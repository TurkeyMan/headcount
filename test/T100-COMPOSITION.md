T-100 explicit fixture composition (D-36)
========================================

Private branch composition/T100, on frozen shell3f7a143; original preparation base
5192f7b. No shared edits, push, landing, restart, deploy, company activation or new
metadata endpoint. This composes explicit fixtures, not a production company route.

Pinned inputs:
- T-100 3f7a143fe6df1cad74909c547b32796c160fff5c (V287): shell/index/assets. Shell
  browser V304/V307/V308 has87 raw PASS =27at1440,28at1280,32at400; all15 PNGs
  author-inspected and4source hashes match. Prior failures remain V257/258,
  V269/270, V293/294 and V301/302; none are overwritten or promoted to acceptance.
- T-101 21291f5 (V290/V291): personal-conversations.js/css, additive Harness
  conversationPage query and separate entry patch. Legacy index/New chooser stays
  when unconfigured; injected list owns its own polling/filters/selected row.
- T-102 eeb317a (V299): exact message-state.js, message-renderer.js,
  message-panes.js/css and message-workspace.js; null context invalidates reads and
  panes, external store retains destination drafts and origin-labelled outcomes.
- T-88 cbd993138a1db2a0f3d419aecc7095d41a7a6f71 (V148): exact company-context.js
  and company-selector.js. They are fixture-served only; no production asset route
  or registry discovery is inferred.

T-100 entry changes are optional local configureMessageWorkspace and
configurePersonalConversationIndex hooks; neither is called by ordinary startup.
With injected workspace, worker Chat and conversation destinations open/focus panes;
other detail/settings/New/Tickets/Attention paths keep legacy renderers and suspend
the message workspace. The conversation callback closes the narrow drawer. A worker
link reopens a closed pane even when its URL is unchanged. Null context suppresses
shell counts/data until explicit valid activation. No Chat/Session draft aliasing.

test/shell-composition-bootstrap.js injects two clearly named fixture companies,
external destination/outcome store, in-memory transport and list adapter. Same
handles/C-n/S-n intentionally collide across companies. Both read/list adapters can
delay responses while ignoring AbortSignal to test epoch rejection. Writes capture
origin and can finish after company navigation. No DB/provider/live mutations occur.

The fixture server transforms ONLY the final startup expression and inserts the
fixture module import when ?composed=1 is explicit. Ordinary HTML is byte-identical
to delivered index.html, checked by test/shell-composition-http.mjs. The fixture is
not a new product mode. It suspends list and panes before clearing sidebar on null
context, closes person details, and reattaches retained list state only with a valid
context. Company metadata and transport remain injected per D-36.

Checks already run on composition: typecheck,35smoke, actual no-build asset/MIME
allowlist+traversal rejection, T101 actual HTTP/entry branches/125-row query suite,
T1025state/transport tests, fixture exact ordinary/bootstrap transform and mutation
refusal, all delivered JS and extracted inline module syntax. Browser kit is prepared
separately; browser execution/visual acceptance for this composition remains open.

Combined browser plan: actual legacy fallback+New chooser, configured no-duplicate
legacy read or composer remount, strong Mine/Discover state, narrow drawer close,
same-route close/reopen, per-view filters/draft/image retention, hidden list/pane
suspension, null→company and ABA stale transcript/list replies, colliding IDs,
origin-bound accepted write/outcome and narrow outcome-log scrolling. Only explicit
fixture transport is exercised. Real touch/dark, T103/T104/T108 and post-T7 integrated
preservation are not proved. Existing model/rename/ticket editors stay legacy details.

Still required: permitted combined browser/visual evidence, independent review,
actual reviewed landed T7/relevant UI rebase and T92 identity/transport integration
before production activation. Preparation checks never establish that gate.

V316 first combined run retainedV323:10checks PASS at1440, then Review search input
showed two rows;1280/400 NOT RUN. No submit/query/request snapshot existed, so cause
unproven. The driver omitted Enter text used by T101's verified runner. Follow-up
keeps all75d2174 application files unchanged, adds fixture request telemetry and
trusted key/form traces, complete Enter text, real visible Search button path and
one-submit/one-query assertions. No direct submit callback or result injection.

V326 follow-up: event-ordered submit observation
---------------------------------------------
Application src/ remains byte-identical to75d2174. V329 retained10PASS then1FAIL
at1440;1280/400 NOT RUN. Its capture-listener microtask labelled completed observed
query empty/prevented false, before keyup observed Review. Exactly one finished
Review request returned C-2 in35.6ms. The phase name asserted completion too early
in this observed run; the earlier V323 cause remains unresolved.

The corrected driver retains that early observation as capture-microtask and adds
an event-bound setTimeout(0) post-dispatch observation. This is event instrumentation,
not an arbitrary readiness sleep or retry. Bounded readiness still fails with raw
traces. Both keyboard Enter and visible Search must produce exactly one trusted
submit, one post-dispatch observation after preventDefault, final Review query and
exact C-2 row, and exactly one finished Review request returning C-2. No .some-only
submit acceptance, direct handler call or synthetic filtered results.

The real lifecycle suspend/resume poll reset remains fixture orchestration for the
bounded <4second search phase. It does not establish normal live-poll/search overlap
coverage. Normal live polling/search interaction remains an explicit evidence gap.
Prior V323/V329 failures are retained separately, never overwritten as acceptance.
