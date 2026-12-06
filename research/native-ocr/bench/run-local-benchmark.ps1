param(
  [Parameter(Mandatory=$true)][string]$CorpusDir,
  [Parameter(Mandatory=$true)][string]$OutDir,
  [string]$DotnetExe = "dotnet",
  [string]$TesseractExe = "C:\Program Files\Tesseract-OCR\tesseract.exe",
  [string]$Split = "all",
  [int]$Limit = 0
)

$ErrorActionPreference = "Stop"
$benchRoot = Split-Path -Parent $PSCommandPath
$ocrBench = Join-Path $benchRoot "OcrBench\OcrBench.csproj"
$rapidBench = Join-Path $benchRoot "RapidOcrBench\RapidOcrBench.csproj"
$paddleBench = Join-Path $benchRoot "PaddleSharpBench\PaddleSharpBench.csproj"
New-Item -ItemType Directory -Force $OutDir | Out-Null

$common = @("--split", $Split)
if ($Limit -gt 0) { $common += @("--limit", "$Limit") }

Write-Host "== build =="
& $DotnetExe build $ocrBench -c Release | Out-Host
& $DotnetExe build $rapidBench -c Release | Out-Host
& $DotnetExe build $paddleBench -c Release | Out-Host

Write-Host "== tesseract baseline =="
$tessResults = Join-Path $OutDir "results-tesseract-psm6-ruseng.jsonl"
& $DotnetExe run --project $ocrBench -c Release --no-build -- run-tesseract --corpus $CorpusDir --out $tessResults --tesseract $TesseractExe --langs rus+eng --psm 6 @common | Out-Host
& $DotnetExe run --project $ocrBench -c Release --no-build -- score --corpus $CorpusDir --results $tessResults --out (Join-Path $OutDir "summary-tesseract.json") | Out-Host

Write-Host "== windows media ocr =="
$winResults = Join-Path $OutDir "results-winocr-ru.jsonl"
& $DotnetExe run --project $ocrBench -c Release --no-build -- run-winocr --corpus $CorpusDir --out $winResults --language ru-RU @common | Out-Host
& $DotnetExe run --project $ocrBench -c Release --no-build -- score --corpus $CorpusDir --results $winResults --out (Join-Path $OutDir "summary-winocr.json") | Out-Host

Write-Host "== paddlesharp cyrillic v5 =="
$paddleResults = Join-Path $OutDir "results-paddlesharp-cyrillicv5-t4.jsonl"
& $DotnetExe run --project $paddleBench -c Release --no-build -- run --corpus $CorpusDir --out $paddleResults --threads 4 @common | Out-Host
& $DotnetExe run --project $ocrBench -c Release --no-build -- score --corpus $CorpusDir --results $paddleResults --out (Join-Path $OutDir "summary-paddlesharp.json") | Out-Host

Write-Host "== rapidocr compatibility probe =="
$rapidResults = Join-Path $OutDir "results-rapidocr-cyrillicv5-probe.jsonl"
$models = Join-Path $OutDir "models\ppocrv5-cyrillic"
if (Test-Path $models) {
  & $DotnetExe run --project $rapidBench -c Release --no-build -- run --corpus $CorpusDir --models $models --out $rapidResults --limit 2 --split dev | Out-Host
  & $DotnetExe run --project $ocrBench -c Release --no-build -- score --corpus $CorpusDir --results $rapidResults --out (Join-Path $OutDir "summary-rapidocr-probe.json") | Out-Host
} else {
  Write-Host "rapidocr probe skipped: model directory not present at $models"
}
Write-Host "benchmark complete"
