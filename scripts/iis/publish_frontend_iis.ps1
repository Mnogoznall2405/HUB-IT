param(
    # Empty means the repository that contains this script. Do not default to a
    # machine-global checkout: it may be switched to another branch or contain
    # somebody else's unfinished work.
    [string]$ProjectRoot = "",
    [string]$IisSitePath = "C:\inetpub\wwwroot\itinvent",
    [string]$CanonicalHost = 'hubit.zsgp.ru',
    [switch]$Mirror,
    [switch]$FreshInstall,
    # Optional .env to inject into ProjectRoot for the build when it is missing
    # or empty there (for example, when building from a git worktree).
    [string]$EnvFile,
    # Explicit commit expected at ProjectRoot HEAD. Without it HEAD must match
    # the local origin/main ref. CopyOnly rollback artifact publishing is exempt.
    [string]$ExpectedSha,
    # Additional VITE_* keys that must compile as enabled (for custom operator-required
    # features). Empty by default: the remaining frontend modules no longer read build flags.
    # Values are never logged.
    [string[]]$RequiredEnabledEnvKeys = @(),
    # Uncommitted source changes are rejected by default; use only for a deliberate hotfix build.
    [switch]$AllowDirty,
    # Copy-only deploy: publish the already-built dist to IIS without npm install/build.
    [switch]$CopyOnly,
    # Copy-only rollback of a pre-guard artifact: skips ONLY the direct-child route shape
    # check in the frontend artifact verification, never asset or manifest integrity.
    [switch]$Rollback
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($ProjectRoot)) {
    $ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

# Resolve junctions or Vite computes index.html paths outside the real tree and fails.
$rootItem = Get-Item -LiteralPath $ProjectRoot
if ($rootItem.LinkType -in 'Junction','SymbolicLink' -and $rootItem.Target) {
    $ProjectRoot = @($rootItem.Target)[0]
    Write-Host "ProjectRoot resolved to $ProjectRoot" -ForegroundColor Cyan
}

function Add-ProjectNodeToPath {
    param([string]$Root)

    $bundledNode = Join-Path $Root "tools\node-v24.14.0-win-x64-full"
    if (-not (Test-Path $bundledNode)) {
        return
    }

    $nodeExe = Join-Path $bundledNode "node.exe"
    if (-not (Test-Path $nodeExe)) {
        return
    }

    if ($env:PATH -notlike "*$bundledNode*") {
        $env:PATH = "$bundledNode;$env:PATH"
    }
}

function Invoke-Npm {
    param(
        [Parameter(Mandatory = $true)]
        [string[]]$Arguments
    )

    Write-Host "> npm $($Arguments -join ' ')"
    npm @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "npm $($Arguments[0]) failed with exit code $LASTEXITCODE"
    }
}

function Install-FrontendDependencies {
    param(
        [string]$FrontendPath,
        [bool]$ForceFreshInstall
    )

    $viteBin = Join-Path $FrontendPath "node_modules\vite\bin\vite.js"

    if ($ForceFreshInstall) {
        Write-Host "Fresh install requested: npm ci"
        try {
            Invoke-Npm -Arguments @("ci")
            return
        } catch {
            Write-Warning "npm ci failed ($($_.Exception.Message)); falling back to npm install"
        }
    }

    if (Test-Path $viteBin) {
        Write-Host "Frontend dependencies look ready; skipping install (pass -FreshInstall to force npm ci)"
        return
    }

    Write-Host "Installing frontend dependencies: npm install"
    Invoke-Npm -Arguments @("install", "--no-audit", "--no-fund")
}

function Invoke-RobocopyDeploy {
    param(
        [string]$Source,
        [string]$Destination,
        [bool]$UseMirror
    )

    if ($UseMirror) {
        Write-Host "Copy dist -> IIS site path (mirror): $Destination"
        robocopy $Source $Destination /MIR /R:2 /W:2 | Out-Null
    } else {
        Write-Host "Copy dist -> IIS site path: $Destination"
        robocopy $Source $Destination /E /R:2 /W:2 | Out-Null
    }

    # Robocopy uses exit codes 0-7 for success variants.
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy failed with exit code $LASTEXITCODE"
    }
}

function Set-CanonicalHostInWebConfig {
    param(
        [Parameter(Mandatory = $true)]
        [string]$WebConfigPath,
        [Parameter(Mandatory = $true)]
        [string]$HostName
    )

    $normalizedHost = $HostName.Trim().ToLowerInvariant()
    if ($normalizedHost -notmatch '^[a-z0-9.-]+$') {
        throw 'CanonicalHost may contain only letters, digits, dots, and hyphens.'
    }

    $content = Get-Content -LiteralPath $WebConfigPath -Raw
    $expectedRedirect = "https://$normalizedHost/{R:1}"
    if ($content -like '*__HUBIT_CANONICAL_HOST__*') {
        $content.Replace('__HUBIT_CANONICAL_HOST__', $normalizedHost) |
            Set-Content -LiteralPath $WebConfigPath -Encoding utf8
        return
    }

    if ($content -notlike "*$expectedRedirect*") {
        throw "web.config canonical redirect is unexpected: $WebConfigPath"
    }
}

function Invoke-GitForDeployment {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Root,
        [Parameter(Mandatory = $true)]
        [string[]]$Arguments
    )

    $output = & git -C $Root @Arguments 2>$null
    if ($LASTEXITCODE -ne 0) {
        throw "git $($Arguments -join ' ') failed in $Root"
    }
    return $output
}

function Assert-DeploymentSource {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Root,
        [string]$ExpectedCommit,
        [bool]$AllowDirtyWorktree
    )

    $insideWorktree = & git -C $Root rev-parse --is-inside-work-tree 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]$insideWorktree -ne 'true') {
        throw "Deployment source is not a git worktree: $Root. Production builds must be traceable to a committed revision."
    }

    $head = [string](Invoke-GitForDeployment -Root $Root -Arguments @('rev-parse', 'HEAD') | Select-Object -First 1)
    if ($ExpectedCommit) {
        $expected = [string](Invoke-GitForDeployment -Root $Root -Arguments @('rev-parse', "$ExpectedCommit^{commit}") | Select-Object -First 1)
        if ($head -ne $expected) {
            throw "Deployment source HEAD $head does not match expected commit $expected. Use a clean release worktree at the approved revision."
        }
    } else {
        $originMain = & git -C $Root rev-parse --verify 'origin/main^{commit}' 2>$null
        if ($LASTEXITCODE -ne 0) {
            throw "origin/main is not available in $Root. Fetch the approved main revision or pass -ExpectedSha explicitly."
        }
        $originMain = [string]($originMain | Select-Object -First 1)
        if ($head -ne $originMain) {
            throw "Deployment source HEAD $head does not match origin/main $originMain. Refusing to publish another branch or unmerged work; use a clean release worktree or pass -ExpectedSha explicitly."
        }
    }

    if (-not $AllowDirtyWorktree) {
        $statusLines = @(& git -C $Root status --porcelain 2>$null)
        if ($LASTEXITCODE -ne 0) {
            throw "git status failed in $Root"
        }
        $relevantStatus = @($statusLines | Where-Object {
            $_ -and ($_.Length -le 3 -or $_.Substring(3) -ne '.env')
        })
        if ($relevantStatus.Count -gt 0) {
            $shown = @($relevantStatus | Select-Object -First 10) -join '; '
            throw "Deployment source has uncommitted changes: $shown. Use a clean release worktree or pass -AllowDirty for a deliberate hotfix build."
        }
    }

    Write-Host "Deployment source verified: HEAD $($head.Substring(0, [Math]::Min(12, $head.Length)))" -ForegroundColor Cyan
}

function Read-ViteEnvAssignments {
    param([Parameter(Mandatory = $true)][string]$Path)

    $assignments = @{}
    foreach ($line in Get-Content -LiteralPath $Path) {
        if ($line -match '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
            $value = $Matches[2].Trim()
            if ($value.Length -ge 2 -and (
                ($value.StartsWith('"') -and $value.EndsWith('"')) -or
                ($value.StartsWith("'") -and $value.EndsWith("'"))
            )) {
                $value = $value.Substring(1, $value.Length - 2)
            }
            $assignments[$Matches[1]] = $value
        }
    }
    return $assignments
}

function Test-ViteEnvValueEnabled {
    param([string]$Value)
    return @('1', 'true', 'yes', 'on') -contains $Value.Trim().ToLowerInvariant()
}

function Assert-ViteEnvFeatureFlags {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,
        [string[]]$RequiredKeys,
        [Parameter(Mandatory = $true)]
        [string]$Description
    )

    if (-not (Test-Path -LiteralPath $Path)) {
        throw "Vite env file not found: $Path ($Description)"
    }
    if ((Get-Item -LiteralPath $Path).Length -eq 0) {
        throw "Vite env file is empty: $Path ($Description). An empty file silently compiles every VITE_* feature flag to off."
    }

    if (-not $RequiredKeys -or $RequiredKeys.Count -eq 0) {
        return
    }

    $assignments = Read-ViteEnvAssignments -Path $Path
    $missing = @($RequiredKeys | Where-Object { -not $assignments.ContainsKey($_) })
    $disabled = @($RequiredKeys | Where-Object {
        $assignments.ContainsKey($_) -and -not (Test-ViteEnvValueEnabled -Value ([string]$assignments[$_]))
    })
    if ($missing.Count -gt 0 -or $disabled.Count -gt 0) {
        $parts = @()
        if ($missing.Count -gt 0) { $parts += "missing: $($missing -join ', ')" }
        if ($disabled.Count -gt 0) { $parts += "disabled: $($disabled -join ', ')" }
        throw "Vite env file $Path does not enable required production feature flags ($($parts -join '; ')). Values are intentionally not logged."
    }
}

Add-ProjectNodeToPath -Root $ProjectRoot

$frontendPath = Join-Path $ProjectRoot "WEB-itinvent\frontend"
$distPath = Join-Path $frontendPath "dist"
$distIndexPath = Join-Path $distPath "index.html"

if (-not (Test-Path $frontendPath)) {
    throw "Frontend path not found: $frontendPath"
}

if (-not $CopyOnly) {
    Assert-DeploymentSource -Root $ProjectRoot -ExpectedCommit $ExpectedSha -AllowDirtyWorktree:$AllowDirty.IsPresent
}

if ($Rollback -and -not $CopyOnly) {
    throw "-Rollback is only allowed together with -CopyOnly for restoring a pre-guard artifact."
}

if ($CopyOnly) {
    Write-Host "CopyOnly: skip npm install/build, publishing existing dist"
} else {
    Write-Host "Build frontend in: $frontendPath"
    # vite.config.js resolves envDir to the repo root (frontend/../..). Chat, mail and
    # task discussion no longer depend on VITE_* build flags, so an absent or empty
    # .env is fine unless the operator explicitly requires custom keys via
    # -RequiredEnabledEnvKeys or injects -EnvFile.
    $rootEnvPath = Join-Path $ProjectRoot ".env"
    $envFileProvisioned = $false
    $envFileExistedBefore = Test-Path -LiteralPath $rootEnvPath
    $rootEnvEmpty = $envFileExistedBefore -and (Get-Item -LiteralPath $rootEnvPath).Length -eq 0
    $shouldProvisionEnv = (-not $envFileExistedBefore) -or $rootEnvEmpty

    if ($shouldProvisionEnv -and $EnvFile) {
        Assert-ViteEnvFeatureFlags -Path $EnvFile -RequiredKeys $RequiredEnabledEnvKeys -Description 'EnvFile supplied for this build'
        Copy-Item -LiteralPath $EnvFile -Destination $rootEnvPath -Force
        $envFileProvisioned = $true
        Write-Host "EnvFile provisioned at $rootEnvPath for this build"
    }

    if ($RequiredEnabledEnvKeys.Count -gt 0) {
        if ($shouldProvisionEnv -and -not $EnvFile) {
            $state = if ($rootEnvEmpty) { 'is empty' } else { 'not found' }
            throw "Vite env file ${state}: $rootEnvPath. -RequiredEnabledEnvKeys was passed, so the build needs a repo-root .env enabling those keys. Pass -EnvFile <path-to-.env> or restore a non-empty .env in the project root."
        }
        Assert-ViteEnvFeatureFlags -Path $rootEnvPath -RequiredKeys $RequiredEnabledEnvKeys -Description 'project root build env'
    }
    $previousCanonicalHost = $env:VITE_CANONICAL_HOST
    $hadCanonicalHost = Test-Path 'Env:VITE_CANONICAL_HOST'
    $env:VITE_CANONICAL_HOST = $CanonicalHost
    Push-Location $frontendPath
    try {
        Install-FrontendDependencies -FrontendPath $frontendPath -ForceFreshInstall:$FreshInstall.IsPresent
        Invoke-Npm -Arguments @("run", "build")
    }
    finally {
        Pop-Location
        if ($envFileProvisioned) {
            Remove-Item -LiteralPath $rootEnvPath -Force -ErrorAction SilentlyContinue
            if ($envFileExistedBefore) {
                New-Item -ItemType File -Path $rootEnvPath -Force | Out-Null
            }
        }
        if ($hadCanonicalHost) {
            $env:VITE_CANONICAL_HOST = $previousCanonicalHost
        } else {
            Remove-Item 'Env:VITE_CANONICAL_HOST' -ErrorAction SilentlyContinue
        }
    }
}

if (-not (Test-Path $distIndexPath)) {
    throw "Build output not found: $distIndexPath"
}

# Verify the compiled routes before touching web.config or the IIS tree. For
# copy-only overlay staging (no -Mirror) the installed tree still serves chunks
# the partial dist omits, so it is passed as the read-only fallback source.
$checkArgs = @((Join-Path $PSScriptRoot 'check-frontend-routes.mjs'), $distPath)
if ($CopyOnly -and -not $Mirror) { $checkArgs += $IisSitePath }
if ($Rollback) { $checkArgs += '--rollback' }
& node @checkArgs
if ($LASTEXITCODE -ne 0) { throw 'Frontend route verification failed before publication.' }

Set-CanonicalHostInWebConfig -WebConfigPath (Join-Path $distPath 'web.config') -HostName $CanonicalHost

New-Item -ItemType Directory -Force $IisSitePath | Out-Null
Invoke-RobocopyDeploy -Source $distPath -Destination $IisSitePath -UseMirror:$Mirror.IsPresent

Write-Host "Frontend published to IIS path: $IisSitePath"
Write-Host "Note: web.config in dist sets maxAllowedContentLength to the IIS uint32 maximum for My Files uploads. Recycle IIS app pool if uploads still return 413."
