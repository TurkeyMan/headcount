param(
    [Parameter(Mandatory)][ValidateSet('Build','Install','Verify','Rollback')][string]$Action,
    [string]$ArtifactDirectory,
    [ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExecutableSha256,
    [ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ProviderSha256,
    [ValidatePattern('^S-1-5-21-\d+-\d+-\d+-\d+$')][string]$ServeSid
)
$ErrorActionPreference = 'Stop'
$name = 'HeadcountForge'
$sc = Join-Path $env:SystemRoot 'System32\sc.exe'
$node = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'nodejs\node.exe'
$program = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) $name
$data = Join-Path $program 'private'
$state = Join-Path $data 'state'
$adminSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$systemSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$exe = Join-Path $program 'HeadcountForge.exe'
$runAs = "NT SERVICE\$name"

function Invoke-Sc([string[]]$Arguments) {
    $output = & $sc @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Service Control Manager refused $($Arguments[0]) ($LASTEXITCODE)." }
    $output
}

function Confirm-OrdinaryDirectory([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a regular directory: $Path"
    }
}

function ArtifactBytes([string]$File, [string]$Expected) {
    $item = Get-Item -LiteralPath $File -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a reviewed file: $File"
    }
    $bytes = [IO.File]::ReadAllBytes($item.FullName)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $actual = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '') }
    finally { $sha.Dispose() }
    if ($actual -ne $Expected) { throw "Reviewed artifact digest mismatch: $File" }
    return ,$bytes
}

function New-ServiceDirectoryAcl([string]$Path, [string]$ServiceRights, $ServiceSid, [string]$ClientSid) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($adminSid)
    foreach ($entry in @(@{Sid=$adminSid; Rights='FullControl'}, @{Sid=$systemSid; Rights='FullControl'},
        @{Sid=$ServiceSid; Rights=$ServiceRights})) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $entry.Sid, $entry.Rights, 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    if ($Path -eq $program) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($ClientSid), 'ReadAndExecute',
            'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    return $acl
}

function Confirm-DirectoryAcl([string]$Path, [string]$Rights, $ServiceSid, [string]$ClientSid) {
    Confirm-OrdinaryDirectory $Path
    $expected = New-ServiceDirectoryAcl $Path $Rights $ServiceSid $ClientSid
    $actual = Get-Acl -LiteralPath $Path
    if (!$actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $adminSid) {
        throw "Unexpected directory owner or inheritance: $Path"
    }
    $sidType = [Security.Principal.SecurityIdentifier]
    $format = { '{0}:{1}:{2}:{3}:{4}' -f $_.IdentityReference.Value, $_.FileSystemRights, $_.AccessControlType, $_.InheritanceFlags, $_.PropagationFlags }
    $expectedRules = @($expected.GetAccessRules($true,$true,$sidType) | ForEach-Object $format | Sort-Object)
    $actualRules = @($actual.GetAccessRules($true,$true,$sidType) | ForEach-Object $format | Sort-Object)
    if (Compare-Object $expectedRules $actualRules) { throw "Unexpected directory ACL: $Path" }
}

function Confirm-InheritedFile([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    $acl = Get-Acl -LiteralPath $Path
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $acl.GetOwner([Security.Principal.SecurityIdentifier]) -notin @($adminSid, $systemSid) -or
        $acl.AreAccessRulesProtected -or @($acl.Access | Where-Object { !$_.IsInherited }).Count) {
        throw "Unexpected file type, owner or ACL: $Path"
    }
}

function Set-ProtectedFileOwner([string]$Path) {
    $acl = Get-Acl -LiteralPath $Path
    $acl.SetOwner($adminSid)
    Set-Acl -LiteralPath $Path -AclObject $acl
}

function New-ForgeService([string]$ImagePath) {
    # Pass the quoted image directly to SCM. Legacy PowerShell native argument handling can strip quotes.
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class HeadcountForgeRegistration {
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenSCManager(string machine, string database, int access);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateService(IntPtr scm, string name, string displayName,
        int access, int serviceType, int startType, int errorControl, string imagePath,
        string group, IntPtr tag, string dependencies, string user, string password);
    [DllImport("advapi32.dll")]
    private static extern bool CloseServiceHandle(IntPtr handle);

    public static void Register(string name, string imagePath, string user) {
        var scm = OpenSCManager(null, null, 2);
        if (scm == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var service = CreateService(scm, name, name, 4, 16, 3, 1, imagePath,
                null, IntPtr.Zero, null, user, null);
            if (service == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            CloseServiceHandle(service);
        } finally { CloseServiceHandle(scm); }
    }
}
'@
    [HeadcountForgeRegistration]::Register($name, $ImagePath, $runAs)
}

if ($Action -eq 'Build') {
    Confirm-OrdinaryDirectory $ArtifactDirectory
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $target = Join-Path (Resolve-Path -LiteralPath $ArtifactDirectory).Path 'HeadcountForge.exe'
    if (Get-ChildItem -LiteralPath $ArtifactDirectory -Force | Select-Object -First 1) {
        throw 'Use an empty artifact directory.'
    }
    & $compiler /nologo /target:exe /platform:x64 /optimize+ /warnaserror+ /reference:System.ServiceProcess.dll "/out:$target" (Join-Path $PSScriptRoot 'HeadcountForge.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Service compilation failed.' }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'provider.mjs') -Destination $ArtifactDirectory
    Get-FileHash -LiteralPath $target,(Join-Path $ArtifactDirectory 'provider.mjs') -Algorithm SHA256
    return
}

if ($Action -eq 'Verify') {
    $service = Get-CimInstance Win32_Service -Filter "Name='$name'"
    if (!$service -or $service.StartName -ne $runAs -or $service.StartMode -ne 'Manual') {
        throw 'Service identity or start mode does not match the reviewed configuration.'
    }
    $expected = '^"' + [regex]::Escape($exe) + '" service (S-1-5-21-\d+-\d+-\d+-\d+)$'
    $match = [regex]::Match($service.PathName, $expected, 'IgnoreCase')
    if (!$match.Success) { throw 'Service command does not match the reviewed executable.' }
    $configuredSid = $match.Groups[1].Value
    if ($ServeSid -and $ServeSid -ne $configuredSid) { throw 'The service client SID differs from the approved Serve SID.' }
    $serviceSid = [Security.Principal.NTAccount]::new($runAs).Translate([Security.Principal.SecurityIdentifier])
    Confirm-DirectoryAcl $program 'ReadAndExecute' $serviceSid $configuredSid
    Confirm-DirectoryAcl $data 'ReadAndExecute' $serviceSid $configuredSid
    Confirm-DirectoryAcl $state 'Modify' $serviceSid $configuredSid
    Confirm-InheritedFile $exe
    Confirm-InheritedFile (Join-Path $program 'provider.mjs')
    foreach ($file in @('config.json', 'app-key.pem')) {
        $path = Join-Path $data $file
        if (Test-Path -LiteralPath $path) { Confirm-InheritedFile $path }
    }
    if ($ExecutableSha256) { $null = ArtifactBytes $exe $ExecutableSha256 }
    if ($ProviderSha256) { $null = ArtifactBytes (Join-Path $program 'provider.mjs') $ProviderSha256 }
    $service | Select-Object Name,StartName,StartMode,State,ProcessId
    return
}

$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Use an elevated Windows administrator shell for this action.'
}

if ($Action -eq 'Rollback') {
    $service = Get-CimInstance Win32_Service -Filter "Name='$name'"
    if (!$service) { throw 'HeadcountForge is not registered.' }
    if ($service.StartName -ne $runAs -or $service.PathName -notmatch ('^"' + [regex]::Escape($exe) + '" service ')) {
        throw 'The registered service is not the expected HeadcountForge installation.'
    }
    $controller = Get-Service -Name $name
    if ($controller.Status -ne 'Stopped') {
        Stop-Service -Name $name
        $controller.WaitForStatus([ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(25))
    }
    Invoke-Sc @('delete', $name)
    Write-Output 'Service unregistered. Protected program and state directories were retained.'
    return
}

if (!$ServeSid -or !$ExecutableSha256 -or !$ProviderSha256) {
    throw 'Installation requires the verified Serve user SID and both reviewed artifact digests.'
}
Confirm-OrdinaryDirectory $ArtifactDirectory
Confirm-OrdinaryDirectory (Split-Path -Parent $program)
if (!(Test-Path -LiteralPath $node -PathType Leaf)) { throw 'The reviewed Node installation is required.' }
if ((Get-CimInstance Win32_Service -Filter "Name='$name'") -or (Test-Path -LiteralPath $program) -or (Test-Path -LiteralPath $data)) {
    throw 'An existing service or protected directory requires operator reconciliation.'
}
$binary = ArtifactBytes (Join-Path $ArtifactDirectory 'HeadcountForge.exe') $ExecutableSha256
$provider = ArtifactBytes (Join-Path $ArtifactDirectory 'provider.mjs') $ProviderSha256
$command = '"' + $exe + '" service ' + $ServeSid
New-ForgeService $command
try {
    Invoke-Sc @('sidtype', $name, 'unrestricted')
    $serviceSid = [Security.Principal.NTAccount]::new($runAs).Translate([Security.Principal.SecurityIdentifier])
    [IO.Directory]::CreateDirectory($program) | Out-Null
    Set-Acl -LiteralPath $program -AclObject (New-ServiceDirectoryAcl $program 'ReadAndExecute' $serviceSid $ServeSid)
    [IO.Directory]::CreateDirectory($data) | Out-Null
    Set-Acl -LiteralPath $data -AclObject (New-ServiceDirectoryAcl $data 'ReadAndExecute' $serviceSid $ServeSid)
    [IO.Directory]::CreateDirectory($state) | Out-Null
    Set-Acl -LiteralPath $state -AclObject (New-ServiceDirectoryAcl $state 'Modify' $serviceSid $ServeSid)
    $providerFile = Join-Path $program 'provider.mjs'
    [IO.File]::WriteAllBytes($exe, $binary)
    [IO.File]::WriteAllBytes($providerFile, $provider)
    Set-ProtectedFileOwner $exe
    Set-ProtectedFileOwner $providerFile
    & $PSCommandPath Verify -ServeSid $ServeSid -ExecutableSha256 $ExecutableSha256 -ProviderSha256 $ProviderSha256
} catch {
    Write-Warning 'The service may be partially installed. Leave it stopped and reconcile using the runbook.'
    throw
}
Write-Output 'Installed stopped. Provision and verify the dummy configuration before requesting activation.'
