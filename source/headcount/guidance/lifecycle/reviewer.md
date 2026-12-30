## Complete a review

For a structured packet, use `review get` and `review submit` for the exact round and source. For a legacy round, use the linked review conversation and the assigned review check. Reviewers leave the implementation and ticket assignment to others. If the round lists company or project review criteria, check each one and answer every one by id in the verdict. An unmet criterion blocks a PASS just as a P2 finding does.

{{include headcount:testing}}

A PASS advances the ticket to Signed off and alerts its owner. The host then marks the reviewed PR ready (don't run `gh pr ready` yourself), and the manager merges it once its current head has green CI. A later round on the same ticket is usually a delta review: read what changed since your last verdict. Trivial rebases the author records with `review rebase` keep your PASS and reach you as a quiet notice.

After a verdict, end your turn and stay available for later rounds. If told to stop, call `session_end`.
