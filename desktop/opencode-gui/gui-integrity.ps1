# Bind the generated GUI to its inputs without depending on drive, filesystem order or timestamps.
function Get-OpenCodeGuiTreeHash([string]$Root) {
    $directory = Get-Item -LiteralPath $Root -Force -ErrorAction Stop
    if (-not $directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a regular OpenCode GUI directory: $Root"
    }
    $entries = [Collections.Generic.List[string]]::new()
    foreach ($item in Get-ChildItem -LiteralPath $directory.FullName -Force -Recurse -ErrorAction Stop) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Unexpected link in OpenCode GUI: $($item.FullName)"
        }
        if ($item.PSIsContainer) { continue }
        $relative = $item.FullName.Substring($directory.FullName.TrimEnd('\').Length + 1).Replace('\', '/')
        $hash = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256 -ErrorAction Stop).Hash
        $entries.Add("$hash  $relative")
    }
    if (!$entries.Count) { throw "Empty OpenCode GUI directory: $Root" }
    $entries.Sort([StringComparer]::Ordinal)
    $bytes = [Text.Encoding]::UTF8.GetBytes(($entries -join "`n"))
    $stream = [IO.MemoryStream]::new($bytes)
    try { return (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
    finally { $stream.Dispose() }
}

function Assert-OpenCodeGuiBuild([string]$RepoRoot, [string]$GuiDirectory) {
    $source = Join-Path $RepoRoot 'desktop\opencode-gui'
    $manifestPath = Join-Path $source 'artifact-manifest.json'
    $receipt = Join-Path $RepoRoot 'artifacts\opencode-gui\provenance.json'
    $rebuild = 'Rebuild with desktop/opencode-gui/build-opencode-gui.ps1 before packaging.'
    if (!(Test-Path -LiteralPath $receipt -PathType Leaf)) { throw "Missing OpenCode GUI provenance. $rebuild" }
    $build = Get-Content -LiteralPath $receipt -Raw -Encoding UTF8 | ConvertFrom-Json
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($build.schemaVersion -ne 2 -or $build.upstreamCommit -cne $manifest.opencode.commit -or
        $build.bunVersion -cne $manifest.bun.version -or
        $build.manifestSha256 -cne (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash -or
        $build.overlaySha256 -cne (Get-OpenCodeGuiTreeHash (Join-Path $source $manifest.packageOverlay))) {
        throw "Stale OpenCode GUI build inputs. $rebuild"
    }
    foreach ($patch in $manifest.patches) {
        if ((Get-FileHash -LiteralPath (Join-Path $source $patch.path) -Algorithm SHA256).Hash -ne $patch.sha256) {
            throw "OpenCode GUI patch does not match the manifest: $($patch.path)"
        }
    }
    if ($build.outputSha256 -cne (Get-OpenCodeGuiTreeHash $GuiDirectory)) {
        throw "OpenCode GUI files do not match the recorded build. $rebuild"
    }
}
