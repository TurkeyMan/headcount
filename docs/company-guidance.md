# Company startup guidance

Server configuration → Company (`#/company`) is available in the normal registered-company app (`/c/<id>/`). The registered name and ID come from the existing registry and remain read-only. The startup-guidance organization label is separate: changing it does not rename the company or selector.

`GET /api/company/<id>/company-guidance` projects only `{exists,company:{name,text}|null,can_edit:true}` after checking the selected company's local operator with `canManage`. The primary legacy endpoint has the same check. Secondary companies explicitly classify this route as a read. Ownership metadata grants no new permission; current humans satisfy the existing manager rule, while agents require a management seat. No registration, setup or runtime is started.

Save reuses `startup_guidance_set` with only its `company` argument, preserving validation (nonempty trimmed label max160, text max8000), management checks and secondary record-only behavior. The first save requires an explicit confirmation because creating this row enables repository startup templates for future session entry prompts. It does not rewrite existing instruction files, backfill homes, or restart workers. Existing last-writer-wins semantics remain.

The editor mounts in the shell-owned stable host. Route/context invalidation disposes it; all asynchronous results check the captured origin/lifetime. Writes use the existing normal journal and original-company Check link. No automatic retry; after uncertain save/readback the form stays locked until the user checks the original company. Loading the page never writes guidance.

Verification: `node --disable-warning=ExperimentalWarning test/company-guidance.ts` runs disposable two-home HTTP and DOM-model tests; `node test/browser/company-guidance.mjs <evidence-directory>` owns an ephemeral Edge process/profile and real two-home fixture, then closes both. No live DB, Host, provider or worker calls. The broader T69 layered configuration/live update design is separate.
