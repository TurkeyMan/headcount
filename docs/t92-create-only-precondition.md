# D72 create-only role assertion

Separate follow-on from reviewed V517/bac971d. V517, V519 and the stopped historical
management-convergence merge remain unchanged. This supplies no UI form, grants,
identity, live mount or worker dispatch.

General tool adapter signature:

    transport.write(uiOrigin, 'position_define', args, {expect:{intent:'create'}})

Only this exact fourth-option shape is supported, only for position_define.
The resulting command is {name:'position_define',args,expect:{intent:'create'}}.
It is cloned before asynchronous work into BOTH the submitted envelope and retained
observation.command. Existing T138-style full-command fingerprint comparisons must
include expect. UI origin/operation/server Origin remain distinct. Existing
three-argument callers retain their prior envelope. Message wrapper writes reject
any fourth option before dispatch. No second adapter/state/ledger is introduced.

The general HTTP wrapper submits this envelope to
POST /api/companies/:company/actions?expect=create. Query and body must agree.
The frozen older transport rejects this unknown query before invoking a writer;
the new gateway also rejects preconditions when strict management mode is absent.
There is no fallback POST without the query/assertion. Injected non-HTTP submit
callbacks must enforce the same paired server contract; an arbitrary callback
does not acquire this guarantee by using the client wrapper. T145 must use the
reviewed paired adapter/backend pin, never an older module that ignores options.

The server accepts only plain expect:{intent:'create'} on position_define. It
derives actual intent/entity from the owning company DB in BOTH preparation and
execution transactions and requires create with no existing entity. The normal
execution scope comparison still rejects changed entity/related target identities.
Thus occupied BEFORE preparation cannot silently become an authorized update;
occupied AFTER preparation cannot become one at execution, even when the actor
also has update authority. Unconditioned editing is unchanged.

This assertion only narrows behavior. Exact grant still requires current active
company/human binding and write-phase descriptor: command position_define, canonical
slug target, entityId:null, intent:create, supplied field names and related parent
role identity when present. Outcome reads require the separate current outcome
grant. T145's form is limited independently to slug/title/kind/optional parent;
an injected capability is only a display hint, not authority or a grant endpoint.

Normalized V517 success/failure/unknown semantics and cached execution are retained.
Known ACK can be checked by exact origin without dispatch. Lost ACK remains local
unknown/no inferred match; pending/unknown interlock survives wrapper recreation
using the same app state. The assertion is never stripped during recovery.

Author checks: initial b05abbd typecheck PASS, fixture reached four groups then
failed an incorrect equal-ID expectation because only Alpha had a prior race role.
Its raw log also records a Node/libuv UV_HANDLE_CLOSING assertion after that failure,
exit -1073740791; cause of that teardown assertion is not established. No unchanged
source retry occurred. Test-only951d6cd seeds the matching Beta role; typecheck,
create8, existing writes12/pane9/management4 PASS. Preserve the failed record rather
than interpreting it as passed. No native/provider/child/crash/browser suite ran.

Final packet is a historical disposable source follow-on, not current09b/live/T1
landing approval. T112 HOLD and production service/proof/ACL/legacy gates remain.
Ordinary remote web/Android identity is T147 design-only; V518 is historical and
D70 withdrawn. No issuer implementation is supplied here.
