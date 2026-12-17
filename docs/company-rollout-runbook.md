# Company rollout runbook (T-219) — nonexecuted operator proposal

Two separate stages, each approved and verified on its own: **A. Headcount alone**, then **B. add OpenWatt and
BeautifulCode**. Nothing here has been run against live data. It needs Morgan's approval of the exact reviewed revision,
a maintenance window and the operator's backup procedure. Registration commands and their rules come from
`docs/company-registration.md` (T-218), which takes precedence on anything about the record itself.

## Before either stage

- **Inventory the current Serve launch:** `HARNESS_HOME`, `HARNESS_COMPANY` (set or unset), the operator handle (`--as`,
  `HARNESS_USER` or config `me`), port, and every flag and environment variable of the pinned preload/follower/restart
  invocation.
- **Check the registry source:** an explicit `--companies <file>` takes precedence over `companyRegistryPath` in the primary
  home's `config.json`. The normal detached Serve launcher should keep its existing invocation. The config-based sequence below
  assumes it does not already pass `--companies`. Both sources accept the version 2 format below.
- **Quiesce and back up:** use the approved shutdown procedure, then take a consistent SQLite backup that covers WAL
  state, config and records. Record hashes of the source, config and backups outside the DB.

## Stage A — Headcount alone

1. Deploy the reviewed revision through the normal source/Serve lifecycle with neither `--companies` nor
   `companyRegistryPath` configured.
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
   entry must have a matching company record and an active local human operator in its own DB. A mismatch, overlap, duplicate
   or missing record prevents the secondary mount.
4. **Add `"companyRegistryPath": "<approved absolute registry path>"`** to the primary home's `config.json`, keeping its
   other keys. A relative registry path resolves from the directory containing `config.json`. Request an ordinary Serve restart
   with the same invocation. At startup a missing or invalid configured registry logs `[web] configured company registry unavailable`
   and leaves Headcount available by itself. Treat that message as a failed activation check. Verify:
   - The selector lists Headcount, OpenWatt and BeautifulCode. Switching companies loads `/c/<id>/`.
   - Each company shows only its own people, projects and tickets. The same local IDs (for example T-1) resolve per company.
   - Before stage C, or for any company the Serve does not schedule, a runtime action in a secondary (for example
     spawning a worker) is refused with "Not available for company …: it has no runtime here".
   - Headcount still behaves exactly as in stage A.

From the build that schedules registered companies (stage C), `serve` runs a Host for every registered company. Before
registering a company on that build, pause it in its own database as stage C describes.

**Rollback for B:** remove `companyRegistryPath` from the primary `config.json`, preserving all other keys. If the Serve
invocation also passes `--companies`, remove that flag and its argument through the approved launcher procedure. Clear both
sources before restarting. If you remove only the flag, startup uses any remaining config path and can mount its secondaries.
For a config-only deployment, request an ordinary restart. If launcher arguments changed, use the approved relaunch procedure
with the updated invocation because an ordinary restart reuses the running arguments.

After restart, verify the new process logs `[web] company registry source: none (Headcount only)` and that
`/api/company-registry` lists only the registered Headcount ID. Confirm the selector agrees. Retain the registry file, all
company homes and databases, and committed records. To remove just one company, remove its entry from the effective registry
and restart.

## Stage C — schedule the registered companies

One Serve runs a Host for each registered company. Each Host uses its own database, homes, markers and recovery. These
are shared across the Serve:

- **Worker cap.** One `maxConcurrent` covers every company. When the cap is full, companies get freed slots in the order
  they started waiting.
- **Pause.** The Serve company's pause (`host_pause`) holds every company. A registered company's own pause holds only
  that company.
- **Sign-ins.** A usage limit on a sign-in holds it in every company that uses it. One company probes each sign-in, and the
  others store a copy of its reading. That copy records no usage history and sends no reset alerts.
- **Process duties.** Restarts, landings, pull request upkeep, worktree requests and forge observation stay on the Serve
  company. `host_restart` from a registered company is refused.

The `serve` command schedules registered companies; `daemon` and `web` do not. An enabled one-turn pilot (`companyPilotPath`
without its `disabled` marker) or a pilot turn still held in custody keeps BeautifulCode off the scheduler, and the log
says why. Custody is held by an occupancy record, a running or claimed BeautifulCode session, or a custody directory that
cannot be read or has moved. Disable the pilot and release its turn first. Then ordinary scheduling replaces the pilot, the
pilot is not activated, and the custody locator is kept as `company-pilot-state.released`. From then on, an unclean stop
is recovered by BeautifulCode's own Host.

**Before the enabling restart.** Every queued session and undelivered notice already in a registered company runs as soon
as its Host starts. A human's direct message or @mention can start an agent that has no live session. For each registered
company:

1. Pause that company in its own database, for example
   `harness host_pause paused=true` with `HARNESS_HOME`/`HARNESS_COMPANY` set to that company.
2. After the restart, check the company's Host heartbeat (`host.alive` names the Serve company as `serveCompany`). Then
   review its queued sessions and undelivered notices, and close or cancel anything that should not run.
3. Resume the company (`host_pause paused=false`). Verify one ordinary hire, a direct message wake and a turn in each
   company. Confirm that the Serve-wide running count stays within the cap.

On a build with web worker controls, a Serve administrator can also pause, resume, hire, spawn and pause workers in a
scheduled company from the web, with that company selected (see "Scheduled companies" in `web-companies.md`). The pause
before the enabling restart still uses the CLI, because the company is not yet scheduled at that point.

**Recovery.** A Serve drain stops every company together. Each company writes its own clean marker, and the Serve company's
marker waits for all of them. At the next start, each Host requeues its own interrupted turns once and releases its claimed
notices.

**Rollback for C:** pause each registered company in its own database (`host_pause paused=true`). Nothing new starts there
and turns in progress finish. To stop scheduling them altogether, revert to the previous build and restart. Their records
stay mounted, and queued work and notices stay stored. Company homes and databases are never removed by either step.
