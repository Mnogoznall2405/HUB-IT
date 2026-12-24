<#
.SYNOPSIS
    HUB-IT deploy: frontend publish (build + IIS) + backend restart + health check.

.DESCRIPTION
    Single entry point so a deploy is one command instead of three scripts.
    Default flow:
      1. scripts/iis/publish_frontend_iis.ps1  (npm build -> robocopy dist -> C:\inetpub\wwwroot\itinvent)
      2. scripts/pm2/restart-backend.ps1 -SkipScanRestart (backend only; chat, Scan and workers keep running)
      3. scripts/pm2/health-check.ps1          (read-only post-check)
    -RollingChat additionally restarts only the dual chat nodes.
    -FullRestart deliberately restarts everything (restart-all) and belongs in
    a coordinated maintenance window.

.EXAMPLE
    scripts\deploy.ps1                  # полный цикл: фронт + рестарт backend без Scan + пост-чек
    scripts\deploy.ps1 -FrontendOnly    # только собрать и опубликовать фронт
    scripts\deploy.ps1 -BackendOnly     # только рестарт бэкенда + пост-чек
    scripts\deploy.ps1 -RollingChat     # дополнительно перезапустить оба узла dual-чата
    scripts\deploy.ps1 -FullRestart     # полный рестарт всего (restart-all) в согласованное окно обслуживания
    scripts\deploy.ps1 -LightRestart    # legacy: restart-backend.ps1 включая Scan
    scripts\deploy.ps1 -DryRun          # показать шаги, ничего не выполнять
    scripts\deploy.ps1 -FrontendOnly -ExpectedSha <approved-sha> -EnvFile C:\secure\production.env
#>
param(
    [switch]$FrontendOnly,
    [switch]$BackendOnly,
    [switch]$LightRestart,
    [switch]$SkipHealthCheck,
    [switch]$DryRun,
    [ValidateSet('auto', 'single', 'dual')][string]$ChatMode = 'auto',
    # Empty means the repository that contains this script. Never silently build
    # another machine-global checkout such as C:\Project\Image_scan.
    [string]$ProjectRoot = '',
    [string]$EnvFile,
    [string]$ExpectedSha,
    [string[]]$RequiredEnabledEnvKeys = @(),
    [switch]$AllowDirty,
    [switch]$Mirror,
    [switch]$FreshInstall,
    [switch]$RollingChat,
    [switch]$FullRestart
)

$ErrorActionPreference = 'Stop'
$scriptsRoot = $PSScriptRoot

if ($FrontendOnly -and $BackendOnly) { throw '-FrontendOnly and -BackendOnly are mutually exclusive.' }
if ($FrontendOnly -and ($LightRestart -or $RollingChat -or $FullRestart)) {
    throw '-FrontendOnly cannot be combined with restart options.'
}
if (($FullRestart -and ($LightRestart -or $RollingChat)) -or ($LightRestart -and $RollingChat)) {
    throw 'Choose only one of -FullRestart, -LightRestart, and -RollingChat.'
}
if ($RollingChat) {
    . (Join-Path $scriptsRoot 'pm2\chat-runtime-mode.ps1')
    # PM2 manages the installed runtime, not the optional frontend build checkout.
    if ($ChatMode -eq 'single' -or (-not $DryRun -and (Get-ChatRuntimeMode -ProjectRoot 'C:\Project\Image_scan') -ne 'dual')) {
        throw '-RollingChat requires dual chat.'
    }
}

$doFrontend = -not $BackendOnly
$doBackend = -not $FrontendOnly
$script:step = 0

function Write-Step([string]$Message) {
    $script:step += 1
    Write-Host "`n=== [$script:step] $Message ===" -ForegroundColor Cyan
}

function Invoke-Step {
    # Hashtable splat: a string[] splat binds "-SaveState" positionally (to -ChatMode).
    param([string]$ScriptPath, [hashtable]$Arguments = @{})
    # Do not check $LASTEXITCODE here: it leaks from the child's last native call
    # (robocopy exits 0-7 on success). Failures inside child scripts surface as
    # thrown errors, which $ErrorActionPreference='Stop' turns terminating.
    if ($DryRun) { return }
    & $ScriptPath @Arguments
}

$publishScript = Join-Path $scriptsRoot 'iis\publish_frontend_iis.ps1'
$restartAllScript = Join-Path $scriptsRoot 'pm2\restart-all.ps1'
$restartBackendScript = Join-Path $scriptsRoot 'pm2\restart-backend.ps1'
$healthCheckScript = Join-Path $scriptsRoot 'pm2\health-check.ps1'

if ([string]::IsNullOrWhiteSpace($ProjectRoot)) {
    $ProjectRoot = (Resolve-Path (Join-Path $scriptsRoot '..')).Path
}

$publishArguments = @{
    ProjectRoot = $ProjectRoot
    RequiredEnabledEnvKeys = $RequiredEnabledEnvKeys
}
if ($EnvFile) { $publishArguments.EnvFile = $EnvFile }
if ($ExpectedSha) { $publishArguments.ExpectedSha = $ExpectedSha }
if ($AllowDirty) { $publishArguments.AllowDirty = $true }
if ($Mirror) { $publishArguments.Mirror = $true }
if ($FreshInstall) { $publishArguments.FreshInstall = $true }

if ($DryRun) { Write-Host '[DryRun] planned steps:' -ForegroundColor Yellow }

if ($doFrontend) {
    Write-Step "Frontend: publish_frontend_iis.ps1 -ProjectRoot $ProjectRoot"
    Invoke-Step -ScriptPath $publishScript -Arguments $publishArguments
}

if ($doBackend) {
    if ($FullRestart) {
        Write-Step "Backend: restart-all.ps1 -SaveState -ChatMode $ChatMode"
        Invoke-Step -ScriptPath $restartAllScript -Arguments @{ SaveState = $true; ChatMode = $ChatMode }
    } elseif ($LightRestart) {
        Write-Step 'Backend: restart-backend.ps1 (backend + Scan)'
        Invoke-Step -ScriptPath $restartBackendScript
    } else {
        Write-Step 'Backend: restart-backend.ps1 -SkipScanRestart'
        Invoke-Step -ScriptPath $restartBackendScript -Arguments @{ SkipScanRestart = $true }
    }
}

if ($RollingChat) {
    Write-Step 'Chat: restart-chat-scale.ps1 -SkipSharedWorkers (dual mode required)'
    Invoke-Step -ScriptPath (Join-Path $scriptsRoot 'pm2\restart-chat-scale.ps1') -Arguments @{ SkipSharedWorkers = $true }
}

if (-not $SkipHealthCheck) {
    Write-Step 'Post-check: health-check.ps1 (read-only)'
    Invoke-Step -ScriptPath $healthCheckScript -Arguments @{ ChatMode = $ChatMode }
}
if (-not $DryRun) { Write-Host "`nDeploy finished." -ForegroundColor Green }
