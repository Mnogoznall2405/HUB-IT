#Requires -Version 7.0
# Compile the local reader and test it against synthetic logs, never invoke MSI.
param(
    [ValidatePattern('\A[a-zA-Z0-9-]{1,15}\z')][string]$ComputerName,
    [ValidatePattern('\A(?:[1-9][0-9]{9}|[0-9a-f]{32})\z')][string]$Attempt
)
$ErrorActionPreference = 'Stop'
if ([bool]$ComputerName -ne [bool]$Attempt) { throw 'Supply both ComputerName and Attempt' }
$compiler = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$agent = (Resolve-Path "$PSScriptRoot\..\..").Path
$out = Join-Path $agent "artifacts\log-reader\$([guid]::NewGuid().ToString('N'))"
$null = New-Item -ItemType Directory -Path $out
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
[IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new("$out\fixture"), $acl)
$inputs = @("$PSScriptRoot\MigrationGate.cs", "$PSScriptRoot\ReadMsiFailure.cs",
            "$agent\src\Hub.Agent.Core\Diagnostics\MsiFailure.cs")
$flags = @('/nologo', '/platform:x64', '/optimize+', '/codepage:65001')
$transport = "$PSScriptRoot\MsiDiagnosticExit.cs"
& $compiler @flags /main:ReadMsiFailureTests "/out:$out\Checks.exe" @inputs $transport "$PSScriptRoot\tests\ReadMsiFailureTests.cs"
if ($LASTEXITCODE) { throw 'Reader test compilation failed' }
& "$out\Checks.exe" "$out\fixture"
if ($LASTEXITCODE) { throw 'Closed log checks failed' }
if ($ComputerName) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($ComputerName.ToUpperInvariant())
    $digest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes))
    $expires = [DateTimeOffset]::UtcNow.AddHours(1).ToUnixTimeSeconds()
    $target = @"
internal static class ReaderTarget {
    internal const string HostHash = "$digest";
    internal const string Stamp = "$Attempt";
    internal const long Expires = ${expires}L;
}
"@
    [IO.File]::WriteAllText("$out\ReaderTarget.cs", $target)
    & $compiler @flags /define:BOUND_READER /main:MsiDiagnosticExit "/out:$out\ReadMsiFailure.exe" @inputs $transport "$out\ReaderTarget.cs"
} else {
    & $compiler @flags /main:ReadMsiFailure "/out:$out\ReadMsiFailure.exe" @inputs
}
if ($LASTEXITCODE) { throw 'Reader compilation failed' }
Get-FileHash -LiteralPath "$out\ReadMsiFailure.exe" | Format-List Path, Hash
