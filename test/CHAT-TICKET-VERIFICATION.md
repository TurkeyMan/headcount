# T-108 ticket title verification

The title-rendering product is already in master (inherited shell code arrived via T-155 PR #19, then PR #23 fixed web assets). This change adds repeatable normal-entry verification and makes the existing JavaScript title-refresh/workspace tests discoverable by the Linux landing gate.

Run the existing API/helper test and newly discoverable regression suite:

    node --disable-warning=ExperimentalWarning test/chat-ticket-titles.ts
    node test/chat-ticket-regressions.ts

For an explicitly authorized browser check, run:

    node --disable-warning=ExperimentalWarning test/chat-ticket-browser.mjs --permitted-browser-run

Node24 and Edge are required. T108_EDGE can override the executable. T108_BROWSER_OUT selects an evidence directory (default t108-browser-evidence in the checkout). The runner creates its own synthetic Harness home, real loopback web server, fresh profile and asynchronous headless Edge child. It reads that profile's ephemeral CDP port and never attaches to another browser or live Harness instance. No agents are started. The fixture serves the normal, unmodified entry and all writes use the existing ticket/chat HTTP tools.

At1280/400/360px it verifies repeated refs, missing refs, literal titles/fallback, native accessible link names, Tab/focus/Enter to the right ticket and Back, real Enter/Send posts, stored-text preservation, metadata-only polling without new messages, side-chat title polling and new replies, wrapping/no horizontal overflow. It retains screenshots, source hashes, assertions, page runtime errors and cleanup observations. The real module/default callback and Session exclusion remain covered by chat-ticket-regressions.ts. This is desktop emulation, not physical touch or a screenreader speech test.

Cleanup first uses Browser.close, waits for the owned child exit, and falls back only to that child's PID tree. It closes the owned fixture, removes its synthetic DB home, and removes the owned profile after observed browser exit. Process/profile cleanup claims are limited to the saved observations.

Evidence is retained outside Git in the ticket vault; generated screenshots/profiles should not be committed. Browser results and exact source/head identity belong on T-108 and its PR review packet.
