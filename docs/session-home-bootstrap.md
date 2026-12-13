# Worker startup instructions

Headcount owns the home and initial-message templates in `src/startup/`. A company enables them by saving its company record with `startup_guidance_set`. Project guidance and role prompts are optional. Configuration belongs to the company database connected to the host, and requires management rights.

## Startup

The host fills the home template with selected identity, company, project and role guidance. A review assignment receives the review lifecycle. A ticket assignee receives the ticket lifecycle. The first user message carries the queued assignment, discovery and current seat notes. Personal notes remain private and are left out of the home files.

Company, project and role text can contain `@kb:article-slug` pointers. A standalone `@include(kb:article-slug)` line embeds the current visible revision from the same company. Missing and archived articles, cycles and depth or include-count limits reduce to a pointer with a diagnostic. Runtime values and task input are inserted literally. The home records the versions of embedded articles.

Fresh homes are created exclusively. Existing instructions remain in place. A partial publication leaves a marker that blocks launch. Backfill and the host’s transition to running share the company database’s write lock. Claude keeps `settingSources: []` and receives only the verified home rendering through its existing transport. Codex starts in the session home. The host still supplies standing guidance and enforces grants and review authority. The queue stores the prepared first message with its conversation attribution before calling a provider. Restart, retry, and standing-seat recovery preserve prepared input.

## Initial rollout

1. After the reviewed source lands, configure the company, project and role text through `startup_guidance_set`.
2. Run `startup_homes_backfill` in preview mode to inventory retained session homes. Then run it with `apply: true` to fill homes without either instruction file. It skips unsafe paths, running sessions and homes with existing instructions. Repeat after running sessions finish if needed. The operation leaves session state unchanged.
3. Verify home discovery and handover on both runtimes. Keep the host-carried guidance until real startup, resume and compaction have been qualified.

Existing homes with locally edited instructions may use those files under the runtime's normal rules. Headcount never imports an unverified home file into Claude.
