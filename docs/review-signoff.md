# When a passing review still waits

Read the latest round with review_get or open the ticket. A PASS records a verdict on particular pull request heads. The server checks eligibility again when applying the required CI results. It can finish a pending review saved by an older server. Repeating the verdict returns the old report and starts no new check.

* If an item is open, resolve it. If a pull request in the result or references is outside the packet, check what it represents. Additional work needs review. Correct an erroneous reference only with authority to edit the ticket.
* Check that the reviewer still qualifies as independent and the same review check is complete. A superseded round or a ticket that has moved on no longer waits on the old event.
* If the repository link or forge connection is missing, ask a manager to restore it. CI must pass on every reviewed head. A recorded trivial rebase can carry approval forward. A substantive change needs review.

The host retries eligible pending reviews automatically. A new vote, waiver or author sign-off is unnecessary. The author path still requires the original binding to match.

The comparison uses the assignee, project, result and reference IDs and versions retained at the pending event. It compares endpoints. It cannot reconstruct intermediate edits, the contents of a removed reference, or the original checklist outcomes. Later text is outside the review. When CI signs off a review its event retains this comparison alongside the candidate ID. Older completed reviews may lack the comparison.
