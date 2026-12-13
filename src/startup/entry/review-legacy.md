{{value task.earlierreview}}Review round {{value task.round}} of {{value task.ticket}} "{{value task.title}}" in {{value task.conversation}}, requested by @{{value task.requester}}.{{value task.reviewnote}}

{{include headcount:testing}}

@{{value task.reviewer}}, read the ticket with `ticket_get`{{value task.revisioncue}} and check the work independently. Use `conv_post` in the review conversation to send findings to @{{value task.requester}}. Record a one-line verdict on check #{{value task.check}}. Mark it done if it passes, or leave it open with an outcome explaining what needs to change. Leave files, ticket status, and assignment to their owners.
