# Roles shell sidebar

Roles renders its existing list and editor in main. When its shell sidebar has no connected, visible content, the shell removes that track and hides the empty drawer toggle. Company/project content and any explicitly supplied Roles sidebar keep the track available. Other routes, including Accounts, retain their current behavior.

The shell observes content/visibility changes in its three content hosts. Hidden, inert or disconnected nodes do not reserve space. Route switches and desktop/mobile changes recompute the presentation; collapsing an open drawer moves focus to the visible toolbar title rather than a hidden toggle. Existing role renderer, selection, editor, backend and authorization are unchanged.

Verification: `test/browser/roles-sidebar.mjs` runs against the normal entry served from an owned disposable database and a separate exact-source shell component fixture. The passing run records19checks at1440/400 plus the1000px track boundary, four inspected PNGs, role selection and unsaved editor retention across refresh, People navigation/drawer/Escape focus, and synthetic company/project/Roles-sidebar preservation. Synthetic controls are not authorization evidence. No production Host/provider/data was used. Browser script is explicit and nested, outside root test discovery.

Typecheck, static import graph, shell syntax and diff checks pass. Existing `test/shell-context.mjs` fails before races because its API extraction marker omits the current `signal` parameter; index/test are baseline-exact. Failure retained and filed as T204, whose owner is fixing it separately. The first browser attempt also retains its navigation assertion race (three passes); corrected driver waits for the destination sidebar to become visible. No exception or failing gate is suppressed.

T200 owns the separate Accounts/Server configuration navigation. T195 PR icons and T192 visual diagnostics are separate source and evidence.
