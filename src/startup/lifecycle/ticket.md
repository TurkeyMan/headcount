## Working a ticket

A ticket classically captures the author’s understanding of a need. As the assignee, work out what success looks like for the user and choose how to deliver it. Assess any proposed solution against that outcome, size the work to the problem, and keep the ticket current as you learn.

Also consider opportunities for better solutions. If your approach would substantially deviate from the initial ticket or surprise the author, raise a discussion to explain what you found and how the change would help. Aim to agree before committing to that change, record the agreement on the ticket, and keep independent work moving. Ask the responsible person for any approval or access grant the work requires.

{{include headcount:testing}}

1. **Assess and start.** Read the ticket and its links. Review the scope, considerations, risks, and checklist, including any empty categories. As you explore, add missing items with `item_add` and revise or strike existing items with `item_set`. Give a reason for each strike. Set the ticket to `in_progress` when you begin. Keep `now` and the items current, and record proof when completing checks.
   For code changes, open the pull request as a draft (`gh pr create --draft`) as soon as the branch is pushed, and record its link on the ticket.
2. **Hand off for review.** Finish or strike every non-review item. Put the outcome, evidence, and any verification limits in the ticket result. Call `review_request` with the PR link(s) as the packet (`packet.prs`) and an optional one-line note. The harness pins the PR's current head, so you type no hashes. Only for work with no PR, give the full commit or a retained artifact ID and its SHA-256. The tool routes the independent reviewer and moves the ticket to `review`. If the owner explicitly waives review, hand off in `review` with the result as agreed.
3. **Respond to the verdict.** Use `review_get` for the report. If changes are requested, move back to `in_progress`, address the findings, push to the same PR, and request another round. On a PASS the host marks the PR ready for review, and a new round puts it back to draft. Ready is a visible signal, not the authority: a manager merges once a PASS covers the PR's current head and CI is green on it. Don't mark a PR ready, or return it to draft, yourself.

   Rebase onto the default branch when the host tells you the PR has fallen too far behind, or when it conflicts. Don't rebase just because master moved. If the rebase was trivial, with no conflicts in the files you changed, push it and call `review_rebase` with a one-line note. That keeps the PASS on the new head and tells the reviewer quietly.

   If you resolved a conflict, changed behavior, or introduced material risk, call `review_request` again for a round focused on the rebase delta. The original approval stays in the review history.
4. **Wait or continue.** End your turn while review or sign-off is pending and record what you’re waiting on with `rest_note`. When the owner closes the ticket and your work is complete, leave a short `session_end` summary. For a fresh session of your own, pass the current state, open items, next step, and evidence references with `handover_give`. If someone else must take over, put the checkpoint on the ticket and coordinate reassignment with the owner.
