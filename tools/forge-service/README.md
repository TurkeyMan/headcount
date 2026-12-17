# HeadcountForge on Windows

HeadcountForge runs the read-only GitHub App under the separate `NT SERVICE\HeadcountForge` identity. The Serve client checks the pipe server PID with SCM. The service verifies the GitHub account, App installation and selected repositories before issuing a reference. The reference authorizes repository-scoped reads. Keep it inside the Serve database and service state.

## Build and verify the artifacts

Use the reviewed source checkout on 64-bit Windows with .NET Framework 4.8 and the approved Node 24 installation at `C:\Program Files\nodejs\node.exe`. Run from the checkout root in PowerShell. Build in a new empty directory outside the checkout.

```powershell
$artifact = Join-Path $env:TEMP ('HeadcountForge-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $artifact | Out-Null
.\tools\forge-service\install.ps1 -Action Build -ArtifactDirectory $artifact
Get-FileHash (Join-Path $artifact 'HeadcountForge.exe'), (Join-Path $artifact 'provider.mjs')
node --test tools/forge-service/provider.test.mjs
node tools/forge-service/client-fixture.mjs (Join-Path $artifact 'HeadcountForge.exe')
```

The provider test uses a disposable same-user pipe, synthetic GitHub responses and a temporary store. The native impostor test requires no registered HeadcountForge service. Retain the reviewed source commit, compiler version, test output and SHA-256 digests of the two reviewed build outputs. Use the reviewed artifacts for installation.

## Install and qualify with dummy data

Use an elevated Windows administrator shell. Obtain the Serve SID from `whoami /user` in the actual Serve account context and compare it to a representative Full worker token. The SID may be shared. Use only the dummy configuration on the isolated instance during qualification.

```powershell
.\tools\forge-service\install.ps1 -Action Install -ArtifactDirectory $artifact `
    -ServeSid $serveSid -ExecutableSha256 $reviewedExeHash -ProviderSha256 $reviewedProviderHash
```

The installer registers the quoted executable as a stopped, demand-start service. Administrators and SYSTEM own the protected files and directories. The Serve SID can run the public helper. The service SID can read `private` and write `private\state`. Create `private\config.json` and `private\app-key.pem` directly in the protected directory. Both files inherit their ACLs and must be owned by Administrators or SYSTEM. Use dummy values first. Build the dummy state and key locally in the same elevated shell:

```powershell
$root = Join-Path $env:ProgramFiles 'HeadcountForge'
$private = Join-Path $root 'private'
$env:HEADCOUNT_FORGE_DUMMY_DIRECTORY = $private
try {
    @'
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const path = process.env.HEADCOUNT_FORGE_DUMMY_DIRECTORY;
const company = 'headcount-forge-dummy';
const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const config = { company, appId: '30', appSlug: 'forge-dummy', clientId: 'dummy30', clientSecret: 'dummy-value',
  adminIds: ['5'], ownerIds: ['10'], callback: 'http://127.0.0.1:4781/github/callback' };
const state = { ['F'.repeat(32)]: { company, installationId: '20', ownerId: '10',
  repositories: [{ id: '40', name: 'fixture/dummy', base: 'main' }] } };
writeFileSync(join(path, 'config.json'), JSON.stringify(config), { flag: 'wx' });
writeFileSync(join(path, 'app-key.pem'), key, { flag: 'wx' });
writeFileSync(join(path, 'state', 'installations.json'), JSON.stringify(state), { flag: 'wx' });
'@ | & (Join-Path $env:ProgramFiles 'nodejs\node.exe') --input-type=module -
    if ($LASTEXITCODE -ne 0) { throw 'Dummy provisioning failed.' }
} finally {
    Remove-Item Env:HEADCOUNT_FORGE_DUMMY_DIRECTORY
}
$admin = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
foreach ($name in @('config.json', 'app-key.pem', 'state\installations.json')) {
    $path = Join-Path $private $name
    $acl = Get-Acl -LiteralPath $path
    $acl.SetOwner($admin)
    Set-Acl -LiteralPath $path -AclObject $acl
}
.\tools\forge-service\install.ps1 -Action Verify -ServeSid $serveSid `
    -ExecutableSha256 $reviewedExeHash -ProviderSha256 $reviewedProviderHash
Start-Service HeadcountForge
```

From the actual Serve SID with ordinary privileges, run the following against the installed dummy service. It reads the dummy repository inventory, checks that direct same-SID callers cannot enroll or request credentials, verifies repository and company refusal, and checks that the service accepts a new client after an incomplete frame. The fixture uses only the local pipe.

```powershell
node tools/forge-service/client-fixture.mjs "$env:ProgramFiles\HeadcountForge\HeadcountForge.exe" --installed-dummy
```

Restart HeadcountForge from the elevated shell and repeat the fixture from the ordinary Serve SID. Compare SHA-256 of `private\state\installations.json` before and after. In representative Full and Confined worker contexts, attempt read and write opens of dummy `config.json`, `app-key.pem`, and state, and creation of a canary under the protected directory. Use open-only write probes (no truncation), report access denial without displaying file contents, and have the administrator check hashes and confirm no canary appeared. Verify workers cannot change the service registration, helper, provider, or their parent directories. Test the actual worker contexts even when the service account and SCM look correct in an administrator shell.

## Verify browser routing and enable the connection

While the dummy service is running, open `http://127.0.0.1:4781/github/callback` from the operator’s actual browser. Expect the callback refusal for an absent OAuth state. This establishes that the browser reaches the Windows host listener. For a browser on another machine, loopback belongs to the browser’s machine and a local shell check cannot qualify that topology.

After the dummy checks pass and the reviewed rollout is authorized, replace the dummy configuration, key and state from the elevated shell while the service is stopped. Repeat ACL and identity verification. The GitHub App owner registers the verified callback, provisions the key and secret into protected storage, and installs the App on selected disposable repositories with Pull requests and Checks read permissions. Configure the immutable GitHub admin and owner IDs. Start the service and restart Serve so it discovers the installed helper. The manager uses **Connect GitHub** in Company Settings and links verified disposable repositories in Projects. Serve starts observing eligible pull requests as soon as the verified links exist. Complete disposable merge and provider-CI qualification before linking repositories used for real tickets.

## Roll back

If a GitHub account was connected for this rollout, disconnect it in Company Settings before unregistering the service. From the elevated shell, run `install.ps1 -Action Rollback`. It checks the registered identity and image, stops HeadcountForge, and unregisters it while retaining the protected files. Confirm the service is absent and the callback port is free. If real credentials were enrolled, have the App owner revoke or rotate them as applicable. Reconcile retained protected files and any partial registration before reinstalling.

References: [Windows service image paths and virtual account credentials](https://learn.microsoft.com/windows/win32/api/winsvc/nf-winsvc-createservicew), [OAuth authorization for GitHub Apps](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app).
