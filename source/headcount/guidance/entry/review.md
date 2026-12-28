Review round {{value task.round}} of {{value task.ticket}}, requested by @{{value task.requester}}. Source {{value task.sourceid}}.

{{value task.packet}}

{{include headcount:testing}}

Read `ticket_get` and `review get` for this round. Confirm that the PR head matches the pinned head, read the diff and CI, and don't re-run the tests. Then use `review submit` with the round and source ID. Supply one verdict, actionable findings grouped P1/P2/P3 with their locations and requested changes, and a supporting report. Keep the review in that record. Ask directly for missing facts that block verification. Leave files, ticket status, and assignment to their owners.

{{value task.criteria}}
