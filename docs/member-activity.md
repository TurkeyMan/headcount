# Member Activity

Opening a member with no remembered tab defaults to Activity: the current assigned ticket and its `now` line, then a bounded activity history, with the existing chat below. Explicit Chat hides the feed and keeps the same composer, draft, pending files and destination send lock. Session retains its own identity and controls. Existing remembered-tab behavior applies across members.

The read-only `GET /api/staff/:handle/activity?before=<event-id>` projection returns up to50 actor-attributed events in descending ID order, a stable older cursor and the active session's currently assigned, nonclosed ticket summary. Older replaces the visible page; Latest returns to the newest page. Polling also refreshes the current ticket. Reassignment or closure clears a stale current-ticket pin.

The projection uses an explicit event allowlist. Conversation/session actions get generic text; raw event payloads and unknown event types are excluded. Approved progress text and readable ticket/KB summaries are bounded and rendered as text. Only existing T/C/KB references become links. This retains the current web server's human read authority and introduces no event schema or mutation tool. `status_update` continues to own progress emission; the feed does not alter ticket state.

T-226 omits routine `message.posted` records in the SQL allowlist before the page limit, so a burst of posts cannot hide meaningful updates. Recognized ticket/status emitter envelopes lose the repeated title and actor; the row and latest/history preview keep a short linked ticket reference. Historical text is never reconstructed from a current ticket title. Session preview preserves its explicit session provenance and uses the same terse projection.

Rest events read only the exact `payload.note` historical row whose `staff_id` matches the event actor, in the current route's bound company DB. Riley C-727 confirms these published rest fields have the same team-list audience as `restOf`; no new schema, permissions or persistence are added. Only mapped category, normalized reason (160 characters), validated target (128 characters) and readable ticket reference are projected. Existing member/decision targets may link to their normal destinations. Missing/mismatched rows use only a valid historical category; absent reason says "No reason recorded." Current/fresh `restOf` is never substituted for an earlier event. Raw payload, note/session IDs and unrelated fields are not returned.

Additional focused checks: `node test/activity-preview.mjs` executes the actual latest/history entry function with literal-text/ref DOM assertions; `node --disable-warning=ExperimentalWarning test/activity-company.ts` exercises real company-prefixed reads with colliding local staff/note/ticket IDs. Expanded Activity HTTP checks cover historical-note identity, missing/cross-actor/corrupt payload fallbacks, reason bounds/target validation, terse status and stable full paging through quiet-event bursts. These are nonbrowser checks; no native layout/keyboard claim follows from them.

The renderer captures destination/context, cancels reads on hide/disposal, and checks request sequence and visibility epoch before updating rows, errors, cursors or the pin. The entry uses its scoped projection transport and invalidates the renderer synchronously on company changes. A projection absent from an injected company's allowlist fails closed.

Optional injected message workspaces keep stable worker Chat and exact Session identities. An Activity URL delegates to their existing Chat destination; the ordinary Activity composer is not mounted alongside it. The standalone `mountMemberActivity` API remains available for a separately coordinated pane wrapper; no generic home transport fallback is installed into company panes.

## Checks

`node --disable-warning=ExperimentalWarning test/member-activity.ts` runs real disposable-home HTTP checks and renderer lifetime checks. It exercises actor isolation, cursor paging under new inserts, current-ticket updates, sensitive sentinels, unknown types, missing references, human reads without subscriptions and landed progress-tool behavior.

For an explicitly authorized browser check, from the repository root:

```powershell
node --disable-warning=ExperimentalWarning test/member-activity/browser.mjs --permitted-browser-run --output=../member-activity-evidence
```

The runner follows the T104 Edge/CDP pattern: a fresh owned profile, asynchronous hidden Edge, ephemeral loopback debugging and synthetic web fixture, trusted keyboard/pointer input, screenshots, source hashes and owned-process cleanup. It launches no agent host and never opens the live database. On an approval or launch refusal, stop; do not switch browser paths to bypass it. Output includes raw failures as well as passes. It checks1280/400 widths, draft/caret/toggles, paging, keyboard send, reference navigation, remembered Context, Session separation, empty/error/retry and stale navigation reads. Physical touch and native clipboard behavior are outside this runner.
