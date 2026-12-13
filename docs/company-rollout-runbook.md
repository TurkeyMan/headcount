# Company rollout runbook (T-219) — nonexecuted operator proposal

Two separate stages, each approved and verified on its own: **A. Headcount alone**, then **B. add OpenWatt and
BeautifulCode**. Nothing here has been run against live data. It needs Morgan's approval of the exact reviewed revision,
a maintenance window and the operator's backup procedure. Registration commands and their rules come from
`docs/company-registration.md` (T-218), which takes precedence on anything about the record itself.

## Before either stage

- **Inventory the current Serve launch:** `HARNESS_HOME`, `HARNESS_COMPANY` (set or unset), the operator handle (`--as`,
  `HARNESS_USER` or config `me`), port, and every flag and environment variable of the pinned preload/follower/restart
  invocation.
- **Check for `--companies`:** if the current launch passes `--companies <file>` (the retired T-203 version 1
  management file), remove that flag in this rollout. The new code accepts only the version 2 format below, so an old file
  makes Serve refuse to start. That refusal is safe, but it is an outage until the flag is removed.
- **Quiesce and back up:** use the approved shutdown procedure, then take a consistent SQLite backup that covers WAL
  state, config and records. Record hashes of the source, config and backups outside the DB.

## Stage A — Headcount alone

1. Deploy the reviewed revision through the normal source/Serve lifecycle, **without** `--companies`.
2. Restart Serve as before and confirm that `/` is the unchanged legacy app: there is no company selector and
   `/api/company-registry` returns `{"companies":[]}`.
3. Stop Serve through the approved procedure. In the same environment as Serve, follow the "Headcount registration in place" steps in
   `docs/company-registration.md`:
   `company-check` (expect "not registered") → `company-register --name Headcount --owner <approved human>` →
   `company-check`. Write down the printed runtime `id` and `home` exactly; stage B uses them.
   If Headcount was already registered under T-218 on its own, the first `company-check` instead prints the record. Accept
   it when every field matches the inventory (runtime ID, name Headcount, canonical home, approved human owner), skip
   `company-register`, and go on to step 4. Any mismatch stops the rollout.
4. Start Serve again, still without `--companies`. Verify:
   - `/` redirects to `/c/<id>/`, and the selector lists only "Headcount".
   - Existing unprefixed deep links such as `/#/tickets/T-1` open the same item under `/c/<id>/#/tickets/T-1`.
   - People, tickets, conversations, attachments, the inbox, review reports and worker sessions all behave as before.
     Headcount keeps every tool, including worker spawn and handover.
   - If a registered record is inconsistent (for example, the home has moved), Serve logs
     `[web] company selector unavailable: …` and stays on the legacy app. Treat that as a failed check and diagnose it
     with the data intact.

**Rollback for A:** redeploy the previous revision. The additive `company` row stays, and older code ignores it. Do not
delete the row or restore a snapshot as a routine rollback (see T-218).

## Stage B — add OpenWatt and BeautifulCode

Only after stage A is verified and Morgan has approved the secondary scope (see "Secondary action table" in
`docs/web-companies.md`; secondaries cannot spawn, wake, hand over, restart or probe).

1. **Create the homes.** For each new company, create an empty home on a path that does not overlap Headcount's home or the other
   company's. Initialise it with an explicit runtime ID equal to the ID that will go in the registry file, and the same
   human operator handle:

   ```powershell
   $env:HARNESS_HOME = '<approved empty home for OpenWatt>'; $env:HARNESS_COMPANY = 'openwatt'
   node src/cli.ts init --me <operator> --name <Operator name> --company-name OpenWatt
   node src/cli.ts company-check   # id openwatt, name OpenWatt, this home, owner <operator>
   # Repeat for BeautifulCode with HARNESS_COMPANY = 'beautifulcode'.
   ```

   Init creates the standard organisation and starts no Host. Back up each new home after its check passes.
2. **Seed projects.** Seed only the approved projects with the ordinary project tools, through the web after step 4 or with
   the CLI under the same `HARNESS_HOME`/`HARNESS_COMPANY`. No worker dispatch: that stays at T-92's separately authorised
   boundary.
3. **Write the registry file** outside every company home, for example next to the Serve launch script:

   ```json
   {
     "version": 2,
     "revision": "rollout-1",
     "companies": [
       { "id": "<Headcount id from stage A>", "home": "<Headcount home from stage A>", "operator": "<Serve operator>" },
       { "id": "openwatt", "home": "<OpenWatt home>", "operator": "<operator>" },
       { "id": "beautifulcode", "home": "<BeautifulCode home>", "operator": "<operator>" }
     ]
   }
   ```

   Headcount must come first, with exactly its runtime ID and home, and its operator must be the Serve operator. Every
   entry must have a matching company record and an active local human operator in its own DB. Startup refuses on any
   mismatch, overlap, duplicate or missing record, before it opens any secondary database.
4. **Restart Serve** with the same launch plus `--companies <file>`. Verify:
   - The selector lists Headcount, OpenWatt and BeautifulCode. Switching companies loads `/c/<id>/`.
   - Each company shows only its own people, projects and tickets. The same local IDs (for example T-1) resolve per company.
   - A runtime action in a secondary (for example spawning a worker) is refused with "Not available for company …".
   - Headcount still behaves exactly as in stage A.

Secondaries have no Host, so messages and mentions there are stored as undelivered notices. Before any later step attaches a Host to a secondary (T-92), review those notices: under T-221 a human's direct message or mention starts the addressed agent.

**Rollback for B:** restart Serve without `--companies`. The app returns to Headcount alone (stage A), and the secondary
homes and records stay as they are. Removing a single company means removing its entry from the file and restarting. No
data is deleted or moved in either case.
