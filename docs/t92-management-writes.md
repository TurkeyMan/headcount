# D67 strict management write preparation

Opt-in synthetic preparation on frozen V508/b7e0f5d. No live resolver, grants,
mount, provider dispatch, provisioning or qualification is supplied. T142 stays
on V508 until a separately reviewed follow-on is deliberately consumed.

## Mount contract

CompanyGateway options.managementWrites={authorize}; CompanyApplication forwards
the same optional policy. Missing option preserves legacy behavior. Present
option requires a synchronous trusted read-only callback returning exactly true.
Strict mode denies legacy tickets/events, panes and subscriptions, even if a
transport advertises those routes. Management GETs still need the separate D65
authorizeManagement callback. Company membership grants neither reads nor writes.

Only current reviewed form fields are admitted:

| Tool | Allowed fields |
| --- | --- |
| position_define | slug,title,kind,reports_to,description,role_prompt,model,account,can_manage,expertise,network,project |
| staff_hire | handle,name,kind,position,persona |
| staff_set | handle,name,model,account,persona,expertise |
| seat_assign | handle,position,until OR remove:true |
| project_define | slug,name,lead,status,health,now |

Unknown tools/fields and client origin/principal extras deny. Existing Zod schemas
and callTool manager/domain checks remain mandatory. Project create status denies
(existing create is Active); descriptions and T1 worker_models are outside this
reviewed form slice. No account/session/worker/host command is allowed. Canonical
role/project slugs must be supplied, rather than granting a pre-normalized alias.

## Authorization and transaction

Grant descriptor is {phase:'write'|'outcome',company,principal,staffId,command,
target,entityId,intent,fields,related}. Target is canonical role/project slug,
canonical staff handle, or JSON [handle,position] for seats. Fields are sorted
argument names; related contains typed old/new account/parent/lead or seat staff
and role keys plus their current local IDs. There are no argument values or raw
private descriptions/personas in this descriptor. Grants must consider the whole
descriptor, including create/update, field rights and related targets; a target
grant alone is not an implicit privilege to assign any account or change managers.

T-309: a position_define naming `project` adds `project:{from,to}`, each
`{key,id}` or null: the role's current binding and the requested one (to:null is
an explicit clear with ""). It is directional, unlike the sorted related set, and
absent for every other command and for position_define without `project`. Only a
canonical slug is admitted; it is resolved in the bound company and the same
value is what the tool binds. A Projects read grants nothing here.

Action preparation authenticates and binds the active human in that company,
derives current scope and checks the exact write grant in a short DB transaction.
Execution enters a new top-level BEGIN IMMEDIATE, rederives intent/entity/related
identity, refuses changes, freshly binds the same principal/staff mapping and
checks the grant again, then invokes real callTool. It never calls the injected
legacy async writer. An already active outer transaction is refused.

Reviewed synchronous graph in current source: tools.position_define ->
Harness.definePosition/setTags; staff_hire -> hire/seat/tags/emit/notices/
describeStaff; staff_set -> setStaff/tags/describeStaff; seat_assign -> seat or
unseat/emit/notices; project_define -> defineProject/emit/notices/renderProject.
All effects here are SQLite synchronous operations; nested DB.tx joins this outer
transaction. Existing renders run before COMMIT so render failure rolls back the
mutation too. This is a source-specific assumption, not a generic wrapper for
Promises or external effects. Any future tool graph change requires re-review.

## Results and uncertainty

Raw callTool values/errors are discarded before response or outcome persistence.
Committed success is {ok:true,value:{status:'completed'}}. A known tool exception
with successful rollback is {ok:false,error:'Action failed'}. Ambiguous commit or
rollback is {ok:null,state:'unknown'} and freezes new strict writes. This is not a
fabricated failure; the V473 adapter rejects a nonboolean terminal flag and keeps
its unknown interlock. Outcome recording failure after commit freezes new writes,
throws only a fixed unknown error, and never retries the accepted command.

Each action has one immutable server Origin and one cached execution promise.
Outcomes are filtered using fresh active company binding, the same staff mapping
and exact outcome-phase grant on captured scope. Revoked grants hide the result,
not turn a completed mutation into failure. Stored metadata is memory-only.

POST still returns server Origin after execution. If that acknowledgement is lost,
V473/T138 retains local unknown with no inferred match or replay. A known ACK may
be checked through authorized outcome reads. No new client correlation scheme,
durable idempotency, reload/cross-tab recovery or cancel/undo semantics is claimed.
The ONE existing V473 module/application state stays byte unchanged.

## Retained author checks

Initial bd9b6f1 typecheck passed; fixture failed because synthetic positions lacked
required titles. 3a9f052 typecheck passed, four groups ran; fixture's wrong DB.close
masked its unchanged-lead race assertion. 63bac6c fixes test-only cleanup/race setup;
typecheck and ten groups passed. 722b6a4 adds two accepted-adapter unknown/reconcile
cases; typecheck, twelve write groups, eight D65 groups, legacy gateway and four
legacy management bridge groups passed. Original argv/environment/time/exit/log
records are retained per revision. No native/provider/child/crash test was run.

Current lineage retains reviewed but UNLANDED T1 dcbc input. Nothing here approves
latest live tree, production identity, filesystem/ACL enforcement, T115 recovery,
provider admission or T112 held execution.
