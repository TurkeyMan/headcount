# Server configuration navigation

The Server cog groups the existing `#/settings` and `#/accounts[/name]` routes.
The contextual sidebar shows both categories and the existing account list beneath
Accounts. The actual account editor, registration, sign-in instructions and action
commands remain in the main view. There is one sidebar track, including on mobile.
Roles keeps its separate empty-sidebar collapse. Populated company/project slots
remain outside the category content and are not removed by category navigation.

Category links use normal hash navigation and route epochs. Accounts checks the
captured route/company lifetime after list and history reads and before callbacks
can navigate following a write. Save's background status refresh may repaint its
one intentional successor account route; a later visit, different route or company
cannot accept that completion. Settings retains its original read-only renderer,
permissions, provenance and post-await guard. Context clearing removes account
data while retaining only static category links. No backend authorization changes.

Verification: `node test/server-configuration.mjs`, `node test/settings.ts`,
`node test/session-ui-integration.ts`, `node test/web-asset-imports.ts`, typecheck.
Explicit native check: `node test/browser/server-configuration.mjs <output>`
uses an owned Playwright Chromium and a disposable real HTTP server/DB. It does
not start a Host, dispatch workers, sign in or contact providers. It covers
1440/400 layouts, deep links, category selection, registration, history, held
Settings/Accounts responses, Roles/People navigation and mobile focus. Synthetic
account data is not production authorization evidence. Existing Settings HTTP/VM
checks cover company invalidation and observation provenance; Accounts VM checks
cover delayed list/history responses after route/company/null/ABA changes.
Deferred Save regressions cover both create/edit successor repaint and departure,
company, null and ABA invalidation. The served browser check holds status refresh
until the immediate post-Save read paints old data, then verifies fresh identity
arrives without manual navigation, using intercepted transport only.
