function Assert-PlainPath([string]$Path) {
    $node = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    while ($null -ne $node) {
        if ($node.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked path' }
        if ($node.PSIsContainer) { $node = $node.Parent } else { $node = $node.Directory }
    }
}

function Assert-Pin([string]$Path, [string]$Digest) {
    Assert-PlainPath $Path
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash -ne $Digest) { throw 'File mismatch' }
}

function Assert-Layout([string]$Root, [string]$Manifest) {
    Assert-PlainPath $Root
    $expected = @{}
    $dirs = @{}
    # Empty cx_Freeze package directories are not listed in File-table pins.
    foreach ($name in @('lib\pywin\debugger','lib\pywin\Demos','lib\pywin\Demos\app','lib\pywin\Demos\ocx',
        'lib\pywin\docking','lib\pywin\framework','lib\pywin\framework\editor','lib\pywin\framework\editor\color',
        'lib\pywin\idle','lib\pywin\scintilla','lib\pywin\tools','lib\shared\doc_convert','lib\shared\llm',
        'lib\win32com\demos','lib\win32com\makegw','lib\win32com\server','lib\win32com\servers','lib\xml\dom','lib\xml\sax')) {
        $dirs[$name] = $true
    }
    foreach ($line in Get-Content -LiteralPath $Manifest -Encoding UTF8) {
        $pair = $line.Split("`t")
        if ($pair.Count -ne 2 -or $pair[0] -notmatch '^[A-F0-9]{64}$') { throw 'Invalid manifest' }
        $expected.Add($pair[1], $pair[0])
        $parent = [IO.Path]::GetDirectoryName($pair[1])
        while ($parent) { $dirs[$parent] = $true; $parent = [IO.Path]::GetDirectoryName($parent) }
    }
    if ($expected.Count -ne 557) { throw 'Incomplete manifest' }
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push($Root)
    while ($pending.Count) {
        foreach ($item in Get-ChildItem -LiteralPath $pending.Pop() -Force -ErrorAction Stop) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked layout' }
            $relative = $item.FullName.Substring($Root.Length + 1)
            if ($item.PSIsContainer) {
                if (!$dirs.ContainsKey($relative)) { throw 'Unknown directory' }
                $pending.Push($item.FullName)
            } else {
                if (!$expected.ContainsKey($relative)) { throw 'Unknown file' }
                if ((Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256 -ErrorAction Stop).Hash -ne $expected[$relative]) { throw 'Modified file' }
                $expected.Remove($relative)
            }
        }
    }
    if ($expected.Count) { throw 'Missing files' }
}

function Get-InstallerProperty($Installer, [string]$Name, [object[]]$Values) {
    $Installer.GetType().InvokeMember($Name, [Reflection.BindingFlags]::GetProperty, $null, $Installer, $Values)
}
