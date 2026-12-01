# CANDIDATES — реестр OCR-кандидатов

Статусы предварительные до локального воспроизведения. Web-research не считается доказательством производительности или точности.

| Кандидат | Тип | Предварительный статус | Ключевые факты для проверки |
|---|---|---|---|
| Tesseract 5.x | native CLI baseline | BASELINE | Уже установлен и используется scan-контуром; rus+eng; TSV даёт координаты/confidence |
| Windows.Media.Ocr | Windows API | ADAPT/BLOCKED pending spike | ru-RU и en-US OCR capabilities установлены на тестовом сервере; требуется проверка unpackaged .NET 8 и AppContainer |
| RapidOCRSharpOnnx (meloht) | .NET + ONNX Runtime + OpenCvSharp | ADAPT candidate | Поддерживает PP-OCRv5/v6; нужны официальные cyrillic ONNX и проверка словаря/препроцессинга |
| SimdPaddleOCR (sdcb) | managed SIMD OCR | ADAPT/BLOCKED | Приоритетно проверить фактический TFM: описание NuGet указывает .NET 10 для части backend; CPU-only режим и кириллицу надо подтвердить |
| PaddleSharp | .NET binding PaddleInference | ADAPT candidate | LocalV5 включает cyrillic rec; тяжёлый native runtime, зато зрелая OCR/табличная экосистема |
| OpenVINO.NET | .NET OpenVINO | ADAPT/BLOCKED | Перспективен для Intel CPU; нужна проверка AMD, поставки runtime и cyrillic pipeline |
| RapidOCRCSharp (RapidAI) | .NET wrapper | REJECT pending license verification | Emgu.CV создаёт GPL/commercial dependency risk; активность ниже альтернатив |
| A3S-Lab/OCR | Rust CLI+MCP | REJECT для русского | Единственная проверенная small-модель без кириллического словаря; проект молодой |
| sceptre | Rust OCR+MCP | ADAPT candidate | Self-contained exe, кириллица через EasyOCR models; требуется реальный запуск и аудит моделей |
| EasyOcrSharp / PaddleOcrNet | .NET wrappers | BLOCKED | По предварительному отчёту требуют .NET 10; пересмотреть при апгрейде платформы |

## Приоритет локальных экспериментов

1. Tesseract baseline.
2. Windows.Media.Ocr spike.
3. RapidOCRSharpOnnx + PP-OCRv5 cyrillic.
4. PaddleSharp LocalV5 cyrillic.
5. SimdPaddleOCR compatibility spike.
6. OpenVINO.NET только после успешного ONNX baseline.

## Локальные runtime-факты 2026-12-01

| Кандидат | Факт | Влияние на вердикт |
|---|---|---|
| Windows.Media.Ocr | unpackaged .NET 8 console запустился на Server 2022; init ~377 ms; warm page smoke ~98 ms | ADAPT candidate, но требуется клиентский Windows 10/11 + AppContainer spike |
| RapidOCRSharpOnnx | официальный cyrillic PP-OCRv5 rec несовместим с embedded dictionary size; воспроизводимый IndexOutOfRange | ADAPT только после патча/custom dictionary; без патча REJECT для русского |
| PaddleSharp | CyrillicV5 offline работает, даёт confidence+boxes; smoke ~3.86 s/page и ~391 MB RSS на 200dpi | ADAPT candidate по качеству, но производительность/размер требуют оптимизации |
| SimdPaddleOCR | net8 возможен только через netstandard2.0 CPU compatibility path; v5 multilingual rec официально roadmap 3.0 | BLOCKED как основной Russian OCR сейчас; spike только с third-party v6 cyrillic fine-tune |

## Updated evidence-based preliminary positions after 100-page benchmark

- Windows.Media.Ocr: strongest speed and best two-column behavior; credible lightweight fallback, but deployment/language-pack/package-identity and orientation pipeline are unresolved.
- PaddleSharp: strongest table and numeric-field recognition, but poor serial-letter exactness, high latency/RSS and very large runtime mean ADAPT only, not INTEGRATE.
- Tesseract: useful baseline for plain documents and serials, but weak tables/two-column/layout; not sufficient as the primary modern OCR alone.
- RapidOCRSharpOnnx: blocked for Russian as shipped; embedded dictionaries contain no Cyrillic and custom dictionary support was not found.

- PaddleSharp EastSlavicV5 10-page probe did not fix serial exactness (serial accuracy 0.1 vs CyrillicV5 0.2 on same subset) and was slower (~6023 ms mean), so it is not a mitigation.


## Size/speed-focused decision input (2026-12-01)

User priority confirmed: speed and small distribution size. Measured consequences:

- PaddleSharp OpenBLAS runtime: output x64-ish ~355 MB and **28.4 s/page mean** (10-page subset) — 7x slower than MKL and still large. PaddleSharp MKL: ~500 MB, 4.3 s/page, 844 MB RSS. Under speed+size priority PaddleSharp is REJECT for ordinary office PCs; no runtime variant makes it small and fast simultaneously.
- Tesseract full install 257 MB, but minimal slice estimate: libtesseract-5.dll 96.8 MB + leptonica/icu deps + rus+eng fast/best traineddata. Even trimmed it is >100 MB class — acceptable as baseline/fallback, not lightweight.
- Windows.Media.Ocr adds ~0 MB to the distribution (OS component), p50 106 ms — best speed+size combination by far. Main risks are deployment environment (language pack, package identity), not size.
- Lightweight neural path worth pursuing: patched RapidOCR/onnxruntime (~15 MB runtime + ~14 MB PP-OCRv5 mobile cyrillic models + cls 1 MB) or future SimdPaddleOCR cyrillic support. This is the only realistic <50 MB neural OCR design identified so far.

## LiteOnnxBench (custom thin adapter over PP-OCRv5 cyrillic)

ADAPT-proven: ~28 MB, p50 648ms, perfect Cyrillic/Latin chars on clean docs. Open issues before INTEGRATE verdict: space recovery, RSS plateau, orientation, table structure. This is currently the ONLY viable lightweight neural path for Russian OCR on office PCs.

