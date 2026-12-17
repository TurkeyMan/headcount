# Run one BeautifulCode worker in Serve

Ordinary scheduling of registered companies replaces this pilot (stage C of `company-rollout-runbook.md`). The pilot applies only while it is enabled (`companyPilotPath` without its `disabled` marker) or a pilot turn is still in custody.

Ordinary Serve starts with the pilot off. An absolute `companyPilotPath` in the primary `config.json` enables the one-turn pilot for the registered `beautifulcode` secondary. The existing web company registry supplies the company home and operator. Daemon, standalone web and the secondary web actions have no pilot entry.

The pilot shares Serve’s worker cap and global pause. Its Host dispatches the one explicit turn without starting a scheduler, recovering a queue or probing account usage. Worker homes, logs, records, tools and ticket grants use the secondary company. The selected project workdir is a writable grant alongside the session home.

## Before enabling

The Windows operator verifies the deployed build with the release owner, identifies the active loopback listener and registry, and records ordinary Headcount status, its effective worker cap, and the current usage and hold state of the selected account. Back up the primary config. Prepare one active BeautifulCode agent with no live session and one open ticket assigned to it. The ticket should ask for a harmless reply containing the smoke marker from the prompt. Its project must exist and the worker’s open tickets must grant exactly the one existing project workdir. The worker’s role must grant no extra folders.

Use the exact existing, enabled BeautifulCode account name, provider (`codex` or `claude`) and model. A default account uses Serve’s existing provider sign-in. Admission checks recorded holds and fresh exhaustion on that profile, including matching accounts in the mounted companies. A dedicated config directory is also accepted when no other mounted company or machine default uses it. The pilot uses the enrolled account and model without fallback. The Serve operator should verify the selected sign-in’s current status before submitting.

## Prepare the worker and ticket

Use the secondary company’s CLI as its management-capable registry operator. Specify the exact tuple selected for the smoke. The commands below use PowerShell 7 native argument passing.

```powershell
$node = (Get-Command node.exe).Source
$cli = Join-Path $checkout 'src\cli.ts'
$env:HARNESS_HOME = $beautifulCodeHome
$env:HARNESS_COMPANY = 'beautifulcode'
& $node $cli company-check
& $node $cli account_list --as $registryOperator
& $node $cli staff_hire --as $registryOperator "handle=$worker" kind=agent "position=$role"
# Use the returned ticket number as $ticket in the binding below.
$workdirs = ConvertTo-Json -InputObject @($workdir) -Compress
& $node $cli ticket_create --as $registryOperator 'title=BeautifulCode worker smoke' 'label=Worker smoke' `
  'brief=Reply with the smoke marker from your prompt. Leave repository files untouched.' `
  "assignee=$worker" "project=$project" "workdirs=$workdirs"
```

Check the company and account readbacks before creating records. Verify the worker and ticket after each successful command. The pilot uses the account and model from its own binding.

## Enable, start and observe

The following PowerShell uses the paths from the verified Serve installation. Set the tuple from the approved smoke ticket and registered company before running.

```powershell
$node = (Get-Command node.exe).Source
$cli = Join-Path $checkout 'src\cli.ts'
$config = Join-Path $primaryHome 'config.json'
$pilot = Join-Path $operatorControlRoot 'beautifulcode-pilot'
$env:HARNESS_HOME = $primaryHome
$env:HARNESS_COMPANY = $primaryCompany

Copy-Item -LiteralPath $config -Destination "$config.before-company-pilot"
New-Item -ItemType Directory -Path $pilot, (Join-Path $pilot 'occupied'), (Join-Path $pilot 'enrollments')
$binding = @{
  version = 1; company = 'beautifulcode'; home = $beautifulCodeHome
  operator = $registryOperator; worker = $worker; ticket = [int]$ticket
  project = $project; workdir = $workdir; provider = $provider
  account = $account; model = $model; enrollment = [guid]::NewGuid().ToString('N')
}
[IO.File]::WriteAllText((Join-Path $pilot 'pilot.json'), ($binding | ConvertTo-Json))

function Set-CompanyPilotPath($path) {
  $settings = Get-Content -Raw -LiteralPath $config | ConvertFrom-Json
  if ($path) {
    $settings | Add-Member -NotePropertyName companyPilotPath -NotePropertyValue $path -Force
  } else {
    $settings.PSObject.Properties.Remove('companyPilotPath')
  }
  $tmp = "$config.company-pilot.tmp"
  [IO.File]::WriteAllText($tmp, ($settings | ConvertTo-Json -Depth 100))
  [IO.File]::Replace($tmp, $config, $null)
}
Set-CompanyPilotPath $pilot
& $node $cli restart --as $primaryOperator
```

Use a new custody directory outside every company home. Check that the replacement Serve is running the approved build and has logged `[pilot]` with `event:"enabled"` and the exact binding. Verify no `started` event exists, the primary state and BeautifulCode state both respond, the global pause is clear and the shared worker cap has room. Use the active listener URL as `$serveUrl`.

```powershell
$log = Join-Path $pilot 'pilot-log.jsonl'
Get-Content -LiteralPath $log
Invoke-RestMethod "$serveUrl/api/state"
Invoke-RestMethod "$serveUrl/api/settings"
Invoke-RestMethod "$serveUrl/api/company/beautifulcode/state"
& $node $cli pilot-request $pilot
Get-Content -LiteralPath $log -Tail 15 -Wait
```

Submit once. The command prints the request ID, which doubles as the smoke marker. Match one `started` and one successful `finished` event to that request and to the company-qualified worker, ticket and session. Read that session’s record in BeautifulCode to confirm the worker got the marker and replied, and that its account, model and writable grant match. Recheck Headcount and retain the binding, request ID, log, spent enrollment and scoped session evidence without credentials. Stop on a refusal, mismatch, interruption or uncertain outcome. Leave any occupied slot reserved for reconciliation.

To read the local transcript after observing a matching qualified session, set `$session` to its local `S-…` part and run:

```powershell
$env:HARNESS_HOME = $beautifulCodeHome
$env:HARNESS_COMPANY = 'beautifulcode'
& $node $cli log $session 80 --as $registryOperator
$env:HARNESS_HOME = $primaryHome
$env:HARNESS_COMPANY = $primaryCompany
```

## Disable and close

```powershell
[IO.File]::WriteAllText((Join-Path $pilot 'disabled'), '')
Get-Content -LiteralPath $log -Tail 15
```

Wait for the `disabled` event from the running Serve. A turn still in progress is stopped and keeps its slot if the outcome is uncertain. Remove the startup setting and use the same Serve restart path:

```powershell
Set-CompanyPilotPath $null
& $node $cli restart --as $primaryOperator
Invoke-RestMethod "$serveUrl/api/state"
Invoke-RestMethod "$serveUrl/api/company/beautifulcode/state"
Get-Content -LiteralPath (Join-Path $primaryHome 'company-pilot-state')
Get-ChildItem -LiteralPath (Join-Path $pilot 'enrollments'), (Join-Path $pilot 'occupied')
```

After the replacement listener is up, verify the second company’s records mount and Headcount remains available. Keep the custody directory and the primary `company-pilot-state` locator. Serve retains one slot if custody is occupied or unreadable, or if the bound secondary cannot be read. A clean, readable and empty slot lets Headcount use the full cap again. The pilot exposes one request command. Releasing an uncertain slot or enrolling another attempt requires a separate decision.

## Custody and verification

Serve disarms requests present at startup. It consumes each later request ID exclusively and spends the enrollment before exposing the runtime. The external `consumed`, `enrollments` and `occupied` records survive a Serve restart or restoration of the secondary database. Startup pins the exact binding. An invalid binding or registry prevents the pilot from dispatching, while the separate locator keeps capacity accounting in effect. One successful application turn with completed Host bookkeeping clears its occupancy file.

The controls use the existing shared Windows identity. Verification with a disposable real child and stub provider covers the launch inputs and application completion. Native process-tree exit and production provider behavior require separate evidence.
