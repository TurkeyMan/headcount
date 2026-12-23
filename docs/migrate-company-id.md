# Rename a company ID

`tools/migrate-company-id.ts` changes a registered company's ID everywhere Serve routes or authorizes by it.
Use it to replace a generated `home-…` ID with a readable one. Conversation, staff and ticket numbers do not change.

## What changes

- The company's entry in `<serve-home>/companies.json` and the record in its own `harness.db`.
- Sign-in grants and personal access token scopes in `auth.db`.
- The `company` owner field of its GitHub credential files in `<serve-home>/github-credentials`.
- Other companies' peer chat links and the stored authors of messages received from it. Existing chats continue under the new address.
- Request bindings that name the company.
- Each launcher file passed with `--launcher`. The tool replaces every mention of the old ID in it.

Historical text stays as written. Examples are messages, notices, event summaries, landing and CI evidence, KB pages and audit
records. The report counts these mentions separately. The tool refuses a company that has sealed finalisation metadata.
It also refuses peer chat requests still in flight.

## Run it

Stop Serve and any `harness web` process on the same Serve home, and wait for them to exit. Then, from the Serve checkout:

```powershell
$rename = @('--serve-home', 'D:\Companies', '--from', '<old-id>', '--to', '<new-id>',
  '--launcher', 'D:\Headcount\launch.ps1', '--launcher', 'D:\Headcount\harness.cmd')
node --disable-warning=ExperimentalWarning tools/migrate-company-id.ts @rename --dry-run
node --disable-warning=ExperimentalWarning tools/migrate-company-id.ts @rename
```

The dry run lists every operational reference it will change and every historical mention it will keep. Search other
launchers, scheduled tasks and scripts for the old ID before applying. The tool cannot find files you do not name.

Serve and standalone web take a shared lock on `<serve-home>/serve-start.lock` before reading the registry and hold it
until exit. The tool needs exclusive access for its entire run. Leave the file in place. The operating system releases
locks when a process exits, including after a crash. Both rename and rollback refuse to proceed while peer chat requests
are pending. Let them finish before stopping Serve and retrying.

The apply also takes a write lock on every company database, `auth.db` and `serve.db`, and fails if any is in use.
It backs up each store to `<serve-home>/backups/company-id-<time>`, rehearses the
rewrite and checks that no operational reference remains. Then it commits each database and publishes the files, with the
registry last. Launchers and credential files keep their permissions. Each launcher is rewritten from its saved copy, so a
resumed run never rewrites one twice, and the tool stops if a launcher has been edited in between.

Before the first commit it writes `<serve-home>/company-id-migration.json`. The file stays until the rename or its rollback
completes, and Serve refuses to start while it exists. If a step fails, the tool renames everything back. If the process is
interrupted, run the same command again to finish the rename, or roll it back. If the automatic rollback also fails, the file
remains; fix the cause and run the rollback command it prints.

Start Serve with the updated launcher. Sign in, open each company, and check its existing peer chats.

## After the cutover

Old `/c/<old-id>/` links, unsent browser drafts and write-recovery links stop resolving. Tell users to open the company again
from the selector. No redirect keeps the old ID in routing.

To return to the old ID, stop Serve and run:

```powershell
node --disable-warning=ExperimentalWarning tools/migrate-company-id.ts --rollback '<backup folder>'
```

Rollback renames the new ID back in every store present now, while holding the same locks. That includes companies registered
and credentials saved since the cutover, so work recorded since then is kept. Launchers return to their saved copies. The database copies in the backup folder are a last resort for manual recovery with Serve
stopped. Keep the backup under the operator's normal retention.
