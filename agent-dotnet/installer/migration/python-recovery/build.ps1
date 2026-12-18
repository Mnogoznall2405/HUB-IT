$ErrorActionPreference='Stop'
$a=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$d=Join-Path $a 'artifacts/python-recovery-1437'
$sdk='C:/Project/dotnet-sdk/dotnet.exe'
if(!(Test-Path $d -PathType Container) -or (Get-ChildItem -Force $d)){throw 'Requires a fresh empty build folder'}
& python.exe -I -B "$PSScriptRoot/prepare.py";if($LASTEXITCODE){throw 'Staging failed'}
$env:NUGET_PACKAGES="$a/.nuget-cache";$env:DOTNET_CLI_HOME="$d/home";$env:DOTNET_ROOT='C:/Project/dotnet-sdk';$env:TMP="$d/tmp";$env:TEMP=$env:TMP;$env:DOTNET_CLI_TELEMETRY_OPTOUT='1';$env:DOTNET_NOLOGO='1';$env:DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE='true';$env:MSBUILDDISABLENODEREUSE='1';$env:DOTNET_CLI_USE_MSBUILD_SERVER='0';$env:WIX_TELEMETRY_OPTOUT='1'
& $sdk build "$d/Recovery.wixproj" -c Release -p:NuGetAudit=false -p:UseSharedCompilation=false "-p:RestoreSources=$d/feed" -m:1 "-p:BaseIntermediateOutputPath=$d/obj/" "-p:OutputPath=$d/msi/" -p:SuppressValidation=true *> "$d/msi-build.log"
if($LASTEXITCODE){throw 'WiX failed'}
$msi="$d/msi/HUB-IT-Agent-PythonRecovery-1437-to-1426-win64.msi"
(Get-FileHash $msi).Hash;Write-Host (Get-Item $msi).Length (Get-AuthenticodeSignature $msi).Status