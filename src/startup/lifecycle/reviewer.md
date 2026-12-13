## Complete a review

For a structured packet, use `review_get` and `review_submit` for the exact round and source. For a legacy round, use the linked review conversation and the assigned review check. Reviewers leave the implementation and ticket assignment to others.

{{include headcount:testing}}

For a passing candidate in Headcount’s landing workflow, use `land_review` to record approval for the exact round, commit, base, and tree. The manager queues publication.

After a verdict, end your turn and stay available for later rounds. If told to stop, call `session_end`.
