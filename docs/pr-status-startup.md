# PR status on links

Serve shows the state of pull request links in every company it runs. It reads each one through that company's forge account, and only for repositories a project links (`src/forge-pr-status.ts`). No setting is needed. An open pull request is read about every 90 seconds while a client is polling, a merged or closed one every 10 minutes. "CI failed" counts the repository's required checks if any are set, otherwise every check on the head.

The pinned setup below is older. It applies only when Serve runs from a company's own home and that company opts in, and it then replaces the reads above.

# Trusted PR status startup

Serve/web read one startup config snapshot for the registry and PR status keys. The keys are validated independently. Existing operator and `--companies` precedence remain unchanged. No registry is required for PR status.

The feature is off unless the primary config has `"githubPrStatuses": true`. The CLI also requires both its primary context ID and the verified record on its already open DB to match the single source-pinned Harness development identity. Copying config into another home cannot enable it. The setting cannot select a company, repository, workflow, URL, credentials or fetch implementation.

One CLI-owned bounded client/cache supplies the existing status projection for public TurkeyMan/headcount ID1494069525. Secondary companies never receive that cache. Existing safe neutral links, freshness, exact-head CI checks and request bounds are unchanged. Web shutdown disposes the cache as the listener finishes draining; startup failure also disposes it. Host drain retains its existing ordering.

Activation requires separate operator authorization after source review and deployment: add the boolean to the authorized primary config, then use the ordinary approved restart. Verify merged #32/#40 rows and freshness separately. Rollback removes the key or sets it false, followed by an approved restart. This change performs no live config write or restart.

The new test exercises the startup builder and actual ordinary HTTP with a synthetic observer, owned temporary homes established before product imports, zero default calls, copied config/registration rejection, independent registry fallback, deduplication and disposal. It does not activate the hard-coded production identity or contact GitHub.
