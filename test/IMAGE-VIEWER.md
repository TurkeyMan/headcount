# Chat image viewer verification (T-117)

Ordinary member/conversation chats and decision side-chats open posted images in a
body-mounted native dialog. Images are a snapshot in message/marker order, with
separate occurrences for repeated attachment references. Previous at the loaded
boundary reads one older page (at most 200 messages); text-only pages require a
further explicit action. The existing attachment endpoint and authorization stay
in place. No schema changes or eager history scan.

The viewer does not remount the transcript/composer or navigate. It restores the
original trigger (or matching occurrence/composer after polling), without scrolling.
Route changes, removal, hiding, or context abort invalidate the viewer and pending
reads. Image load completions cannot overwrite newer history status.

## Checks

- `node --disable-warning=ExperimentalWarning test/image-viewer-http.ts`: real
  disposable HTTP service, chronological bounded paging, invalid cursors, existing
  image/missing-image responses, inline syntax, duplicate occurrence ordering.
  The landing runner discovers this test. Its fixture is nested under `fixtures/`
  so it cannot be mistaken for an independently runnable test/server.
- `node --disable-warning=ExperimentalWarning test/image-viewer-browser.mjs`:
  owned disposable Edge profile and actual web service, 1280x860 and 400x860.
  Captures screenshots, actual key modifiers/focus, partial and complete results,
  exact source hashes, and owned process/temp cleanup. `T117_OUT` selects the
  output directory; optional `T117_PORT`/`T117_EDGE` override defaults. Port selection
  otherwise reserves a kernel-assigned loopback port before starting the service.
- Existing `chat-refresh.mjs`, `chat-ticket-refresh.mjs`, `chat-ticket-entry.mjs`,
  and `draft-files.mjs` exercise retained refresh/draft/ticket-reference behavior.

The browser fixture uses native CDP clicks/text/keys, synthetic file paste, and
held **real** fetch responses to exercise late reads and same-window polling.
It also covers image loss/restoration, history read failure/retry, navigation,
origin removal, sparse history, single/no images, and real decision side-chats.
The drawer precedence check programmatically activates a thumbnail over an open
drawer, then uses native Tab/Escape. No product CSS overlays or API response mocks.
This is button geometry/emulation coverage, not a real touch-device test.

## Boundaries and retained failures

Explicitly injected company message workspaces still lack an approved company-aware
attachment/history resource (T-102 consultation C-398). This PR does not change that
renderer/transport, add a fourth callback argument, or activate company routing.
It retains ticket-reference metadata and company cancellation in the ordinary UI.

Historical V-339/V-357 preparation was based on older source. The first helper run
V-344–350 failed because the fixture sent Alt (CDP bit 1) instead of Shift (bit 8).
The corrected current-master run verifies the actual DOM `shiftKey` and focus.
Two further partial author runs are retained: one asserted the disabled Previous
button while history was still loading; the other deleted a fixture message but
left its FTS row, causing ID reuse to fail at the second viewport. Both were fixture
errors; completion waits and fixture FTS cleanup were corrected. No partial run is
reported as full acceptance. Screenshots wait for image completion; narrow draft
preservation is asserted in the DOM because its composer can be below the still
image viewport.

Raw evidence and exact commit are linked on T-117 and its GitHub PR. No live data,
shared host, or restart is involved in these checks.
