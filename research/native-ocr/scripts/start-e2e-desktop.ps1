# Starts the E2E build of HUB Desktop with OpenCode kit + OCR enabled for this session only.
# See research/native-ocr/E2E_OWNER_INSTRUCTIONS.md.
param(
    [switch]$OcrOff
)

$ErrorActionPreference = 'Stop'
$exe = 'C:\Project\HUB-IT-ocr-int\desktop\Hub.Desktop\bin\Release\net8.0-windows10.0.17763.0\win-x64\HUB.Desktop.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw "E2E desktop build not found: $exe — build desktop/Hub.Desktop in Release first"
}
$kitRuntime = 'C:\Project\HUB-IT-ocr-int\artifacts\opencode\runtime'
if (-not (Test-Path -LiteralPath (Join-Path $kitRuntime 'bun.exe') -PathType Leaf)) {
    throw "OpenCode kit runtime not found: $kitRuntime — run desktop/build-assistant-kit.ps1 first"
}

$env:HUB_DESKTOP_ENABLE_OPENCODE_DEV = '1'
$env:HUB_OPENCODE_ARTIFACT_ROOT = $kitRuntime
$env:HUB_DESKTOP_WEBVIEW2_CDP_PORT = '9222'
if ($OcrOff) {
    Remove-Item Env:HUB_DOCUMENTS_OCR_ENABLED -ErrorAction SilentlyContinue
    Write-Host 'OCR feature flag: OFF (feature-flag-off scenario)'
} else {
    $env:HUB_DOCUMENTS_OCR_ENABLED = '1'
    Write-Host 'OCR feature flag: ON for this session only'
}

Write-Host "Launching $exe with CDP on 127.0.0.1:9222 ..."
Start-Process -FilePath $exe
Write-Host 'Desktop started. Log in interactively, open HUB Assistant, then run modelb-acceptance.js — see E2E_OWNER_INSTRUCTIONS.md'
