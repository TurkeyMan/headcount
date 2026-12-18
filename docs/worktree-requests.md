# Configure worktree requests

Serve enables requests in every company it runs for projects named in the operator's `HARNESS_WORKTREE_REPOS` startup environment. Give each company and project pair a canonical, standalone backing repository, an existing local base ref and the existing directories approved for worktree destinations. These example values use a bare repository kept apart from the live checkout and company data.

```json
[
  {
    "company": "headcount",
    "project": "server",
    "repo": "D:/worktree-sources/headcount.git",
    "base": "refs/heads/master",
    "destinations": ["D:/worker-checkouts/headcount"]
  }
]
```

Use a repository maintained by the operator. Serve uses its local refs and objects. Update its base outside this command. Keep repository configuration, Git metadata and the launcher under the operator's control. Only enable this for workspace paths whose directory structure is stable while a request runs.

An active assignee or manager calls `worktree_request` with a ticket and an absolute path. Give an existing empty directory or a new child of an existing directory. The path must fall inside an operator-approved destination and an existing caller write grant. Editing the ticket's workdirs cannot expand the operator's destination roots. A manager without a worker session can use existing shared roots or roots granted by their own assignments. The tool adds no grants.

Read `worktree_status` with the request number. Serve reports the actual path, branch, base ref, and exact base commit when ready. Requesting the same worktree again preserves local edits and reports the original base. An unrelated directory or a conflicting branch produces an error.

A linked worktree stores Git metadata in the backing repository. Native Windows Confined opened, read and edited the checkout in verification. Git add and commit were denied at the linked `index.lock`, including when the fixture had separate writable roots for worktree metadata, objects and topic refs. Git publication is qualified under Full shell access, which shares the operator account's OS permissions. Serve refuses worktree requests when the caller's grants include the backing repository configuration.
