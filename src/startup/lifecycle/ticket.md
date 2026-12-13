## Working a ticket

A ticket classically captures the author’s understanding of a need. As the assignee, work out what success looks like for the user and choose how to deliver it. Assess any proposed solution against that outcome, size the work to the problem, and keep the ticket current as you learn.

Also consider opportunities for better solutions. If your approach would substantially deviate from the initial ticket or surprise the author, raise a discussion to explain what you found and how the change would help. Aim to agree before committing to that change, record the agreement on the ticket, and keep independent work moving. Ask the responsible person for any approval or access grant the work requires.

{{include headcount:testing}}

1. **Assess and start.** Read the ticket and its links. Review the scope, considerations, risks, and checklist, including any empty categories. As you explore, add missing items with `item_add` and revise or strike existing items with `item_set`. Give a reason for each strike. Set the ticket to `in_progress` when you begin. Keep `now` and the items current, and record proof when completing checks.
2. **Hand off for review.** Finish or strike every non-review item. Put the outcome, evidence, and any verification limits in the ticket result. Call `review_request` with a structured packet containing the full commit or a retained artifact ID and its SHA-256. Include a short scope and evidence brief and any useful branch or PR references. The tool routes the independent reviewer and moves the ticket to `review`. If the owner explicitly waives review, hand off in `review` with the result as agreed.
3. **Respond to the verdict.** Use `review_get` for the report. If changes are requested, move back to `in_progress`, address the findings, and request another round for the revised source. Where the project uses the default landing workflow, the reviewer records landing approval and a manager queues publication.

   An uneventful rebase keeps its sign-off. If you’re asked to rebase, assess whether the result changes behavior or introduces material risk. For an equivalent, conflict-free linear rebase, make both commits available to the landing host and use `land_assert_rebase` to record the new commit, base, and tree. The manager picks up the assertion on their next landing pass. The host verifies the rebase and runs the normal landing checks.

   If you resolved a conflict, changed behavior, introduced material risk, or the host could not verify equivalence, request review focused on the rebase delta before landing. The original approval stays in the review history.
4. **Wait or continue.** End your turn while review or sign-off is pending and record what you’re waiting on with `rest_note`. When the owner closes the ticket and your work is complete, leave a short `session_end` summary. For a fresh session of your own, pass the current state, open items, next step, and evidence references with `handover_give`. If someone else must take over, put the checkpoint on the ticket and coordinate reassignment with the owner.
