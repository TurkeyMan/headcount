# One Headcount app for every registered company (T-219)

The normal Serve web app serves every company whose SQLite database holds a verified company record (T-218,
`src/company-registration.ts`). There is one shell, one set of routes and one selector. The T203 dedicated
`/companies` page and its Projects-only mode are retired, and the path returns 404.

## Startup

Set `HARNESS_SERVE_HOME` or pass `harness serve --serve-home <directory>`. The flag takes precedence. The directory owns
`companies.json`, `auth.db`, `github-credentials`, `forge.json` and `serve.db`. Use the same home for
`auth-bootstrap`. With the setting unset, Serve uses `HARNESS_HOME` or the default data directory. Existing
`--companies` and `config.json` registry path settings still work.

Use `--web-dir <directory>` or `HARNESS_WEB_DIR` to serve a standalone web app. The flag takes precedence.
The directory must contain `index.html`. Serve uses `login.html` for sign-in and `serve-users.html` for
account settings. Requests under `/assets/` look in the directory's `assets/` folder first and then in
the directory itself. Serve reads the files on each request, so replacing assets needs no restart.
With neither setting, Serve uses the bundled web directory when installed. If it is absent, the API
and signed-out root readiness response remain available, and missing UI pages return HTTP 404.

A Serve home can start with only a registry. Each entry names its company ID, absolute data directory and active
local human operator. The order is used for navigation. The companies have equal scheduling and permissions.

```json
{ "version": 2, "revision": "r1", "companies": [
  { "id": "openwatt", "home": "D:/Companies/openwatt", "operator": "manu" },
  { "id": "headcount", "home": "D:/Companies/headcount", "operator": "manu" }
] }
```

The registry checks canonical roots, overlap, duplicate identities and each database's registration record before it
opens the company handles. The legacy single-company launch also works without a registry. A registered single company
gets the selector. An unregistered company gets the unqualified web routes.

## Binding

- **Server:** `/api/company/<id>/<rest>` runs the ordinary `/api/<rest>` route on that company's `Harness`, as the signed-in user’s granted local human. Unqualified company routes use the first mounted company for legacy clients. An unknown or empty ID returns 404 and never falls back.
- **Page:** `/c/<id>/` serves the same `index.html`. At load the page derives one immutable API base, and every `api()`, `tool()`, inbox, attachment, command-result, log/screenshot and review-report URL uses that base. Switching company loads the other company's page.
  - Bare `/` resumes the last still-registered company (`localStorage`).
  - Unqualified hash deep links open in the first mounted company, subject to the user’s grant.
  - `/c/<unknown>/` returns a 404 page.

## Writes across navigation

Each write is journalled in `localStorage` (`headcount.writes`) before it is sent.

- **Journal first, or not at all:** the pending entry must be stored and read back before the request starts. If storage refuses the write (denied, quota) or the stored journal cannot be read or parsed, the write is refused with "Not sent: this change could not be recorded first" and nothing is sent. Damaged history is never treated as empty or overwritten; the page reports it and leaves the stored bytes as they are.
- **Removed only on a definite outcome:** the entry is removed after the complete response body has been read, parsed and validated: a tool reply `{ok:true}` with a 2xx status, or a server refusal `{ok:false}` with a 4xx status (other routes: 2xx with a JSON body, or a 4xx `{ok:false}`). Anything else is unknown: a cut-off or malformed body, a 5xx, or a reply of the wrong shape. If removing or marking the entry fails, the still-pending entry is shown as unknown anyway.

- **Lost response or the page leaves:** on a network error, switch, Back, Reload or close, the entry becomes an *unknown* bound to its origin company. Every company page shows it with a "Check in <company>" link to the origin route. It is never retried, completed or released automatically, and the person dismisses it.
- **What "Check in <company>" does:** it only opens the origin company's page at the route the write was made from, so the person can inspect the current state by hand. It reads no operation outcome, calls no outcome route and changes nothing; the entry stays *unknown* until the person dismisses it. No write is ever replayed.
- **Switching company:** the selector waits up to 10 s for in-flight writes, then leaves. Anything still pending stays unknown, never "failed".
- **Pending entries:** an entry from this page whose request is no longer running shows as unknown at once; one from another page shows as unknown after 2 minutes.

## Lifecycle

- Web close stops accepting connections, waits for admitted handlers, then closes the registry's handles. The CLI
  drains the company Hosts and closes their scheduling handles. Legacy launches can lend the web a single open handle.
- **Client abort (T-203 case):** a handler whose client disconnects mid-request still counts as admitted. Close waits for it to settle before closing owned handles. Two tests: (a) a secondary handler admitted and paused after parsing, whose client then disconnects; the owned DB stays open and usable until the handler is released, then close completes and closes it; (b) the parser case, half a request body then a dropped socket.

## Companies with no runtime here

Every company this Serve runs has the same routes and tools. For a registered company that this Serve does not run (a mount
under `web` or `daemon`, a company kept on its pilot, or one whose Host could not start), nothing may queue, wake, restart or
probe a runtime through the web app. The table lives in `SECONDARY_ROUTES` and `SECONDARY_TOOLS` in `src/web-companies.ts`.
It is an allowlist: any route or tool missing from it, including tools added later, is refused with **403 before its handler
runs**, before any DB access for that request.

### Companies this Serve runs

When `serve` runs a company's Host, the web serves that company on its scheduling handle instead of the fenced one, with
every company capability: worker controls and session imports, reviews, PR policy, forge accounts, project repositories and
the CI gate, AI accounts, Shell access (`codex_sandbox`), the vault and every other company tool. Each acts only on the
selected company, and its own Host carries the work out. Each such Host also runs that company's own forge observation,
PR ready/draft transitions and worktree requests. The condition is the Serve's actual scheduler membership
(`ServeCompanies.harnessOf`), not the registry entry.

The Account page gives Serve administrators process-wide status and settings, pause and graceful restart, and user and
company-grant management. Each `/api/serve/*` request needs the browser's session cookie, the exact configured Origin
and `is_server_admin`. Browser reads use same-origin JSON POSTs so the browser supplies Origin. Bearer tokens have no
access to these routes. A company pause holds its own workers. The Serve pause drains current turns across all companies,
holds new work and survives restart.

Classes:
- **read:** no writes.
- **record:** writes rows or files in that company's own DB/home only. The web request itself starts nothing. Since T-221, a Host starts any agent with no live session when a human sends it a direct message or @mention. Under `serve`, that company's Host delivers the stored notices as it does for Headcount. While the company is paused, or under `daemon` or `web` alone, they stay stored.

Two layers sit behind the table:

1. `FencedHarness` overrides `queuePrompt` and `handOver`, the only paths that create or requeue sessions. Callers include worker spawn, reviewer hire, worker revival, handover and directed prompts. Any indirect path from an allowed tool throws.
2. Every secondary `POST /api/tool/*` runs inside one SQLite transaction, so a fenced throw rolls back every row that tool wrote. The rollback covers SQLite only. The one file effect a classified tool has is an image attachment (`conv_open`/`conv_post` `images`), written inside that company's own `attachments/` directory. If the call fails, exactly the files that call placed are removed: `FencedHarness.post` records each placed path from the call's own attachment rows while the transaction is open, and `FencedHarness.runTool` removes only those. Files placed by any other request are never touched (tested with a foreign file written into the same directory during a failing call).
3. A denied operation (403) runs no handler, so it leaves no row, notice, wake, session, file or external effect. The test compares the row count of every table before and after the denied set.

### Direct routes

| Route | Class |
|---|---|
| `GET /api/state`, `/settings`, `/model-options`, `/staff/:handle`, `/staff/:handle/activity`, `/staff/:handle/progress` | read |
| `GET /api/session/:id`, `/session/:id/log`, `/session/:id/record` | read |
| `GET /api/conversations`, `/conversation/:id`, `/conversation-page`, `/inbox` | read |
| `GET /api/positions`, `/memory`, `/graveyard`, `/stoppages`, `/tickets`, `/ticket/:id`, `/tickets/:id/reviews/:round/report` | read |
| `GET /api/accounts`, `/usage-history`, `/accounts/:name/history` | read (DB rows only) |
| `GET /api/command-result/:id/:file`, `/attachment/:id` | read |
| `POST /api/inbox/read` | record |
| `POST /api/positions/:slug/workdirs` | record |
| `POST /api/tool/:name` | per tool, below |
| `POST /api/accounts/refresh` | **refused**: provider usage probe |

For secondaries, PR status refresh and Host settings observation are not wired at all: `prStatuses` and `hostSettings` are undefined.

### Tools

- **read:** account_list, attachment_view, command_result_view, context_get, conv_list, conv_read, decision_get, decision_list, events_recent,
  kb_history, kb_read, knowledge_query, org_chart, project_list, project_status, record_read, review_get, search,
  sessions_list, sessions_summary, staff_list, stoppages, subscriptions, tags_list, template_list, ticket_get, ticket_list,
  vault_search, who_knows, whoami.
- **record:** ask_assistance, ask_decision, broadcast_wake (a preference flag), code_ref_add/remove/update,
  context_delete/set, conv_conclude/edit/invite/open/post, decision_answer/revise/withdraw, escalate, expertise_set, issue_file,
  item_add/set, kb_archive/write, link_add, milestone_set, position_clone, position_define, project_define, rest_note,
  review_submit, seat_assign, staff_set, startup_guidance_set, status_update, subscribe/unsubscribe,
  template_define, ticket_create/note/update.
  - A record tool can reach worker revival or a directed prompt indirectly, for example by assigning a retired agent or answering a decision. That path hits the fence and the whole call rolls back with an error.
- **record, with argument limits:**
  - `broadcast_notice`: only with `delivery` omitted or `next_turn` (an Inbox record). `wake_related_idle` and `wake_all_idle` are refused (T-158).
  - `inbox`: a read; with `mark_read: true` it also writes read flags on the operator's own notices (a record mutation, allowed).
  - `staff_pause` is **refused** (absent from the table). Pausing a running agent with `now` writes `sessions.pause_now`, and resuming an agent clears it on its live session. Neither goes through `queuePrompt`/`handOver`, so `FencedHarness` also overrides `setPaused` and `closeSession` to throw, as a second line behind the table. The test keeps running, queued and idle session rows byte-identical across refused pause and resume calls.
  - `position_delete`: only for a vacant role (`expected_occupants` empty). Deleting an occupied role retires its agents and can close a quiescent idle session (T-183). That is a session-state effect, so it is refused for secondaries. `staff_retire` (T-236) is refused for the same reason: it can close a quiescent idle session. `staff_restore` is refused because it can reopen a warm session. `staff_delete` (T-237) is refused as runtime work: it removes session homes and runtime transcript files outside the company DB. **For Morgan's scope decision:** with `staff_pause` and occupied-role deletion refused, no allowed secondary operation writes session state; allowing either would be a scope change.
  - `staff_hire`: only `kind: "human"`.
- **refused (absent from the table):**
  - Queue or steer sessions: worker_spawn, session_input/switch/handover/end, handover_give, review_request.
  - host_restart.
  - Provider config: account_define/delete.
  - Headcount host git: land_request/review/status/assert_rebase.
  - Files outside the company DB: vault_store/fetch, record_command, startup_homes_backfill.
  - Not classified: finalisation_*.

`test/web-companies.ts` asserts that every current tool is either classified or refused, and that the table names only existing tools.

## Checks

- `test/web-companies.ts` (in `npm test`): real HTTP over disposable homes with colliding local IDs (T-1, C-1, A-1, @operator):
  - legacy, Headcount-alone parity, three-company routing
  - denial before handlers, fence rollback
  - lifecycle, refused bindings
- `test/browser/web-companies.ts` (in the web-boot CI job): real Chromium:
  - Headcount alone, selector switching, history and deep links
  - per-company attachments, unknown company
  - a held acknowledgement across a company switch, then Reload
