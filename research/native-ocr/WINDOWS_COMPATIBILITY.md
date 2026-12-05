# WINDOWS_COMPATIBILITY

## Уже подтверждено на тестовом сервере

- Windows Server 2022, Xeon Gold 6248R, 16 logical processors, 32 ГБ RAM.
- Portable .NET SDK 8.0.427 доступен.
- Tesseract 5.4.0 установлен, доступны `rus`, `eng`, `osd`; найдены AVX/AVX2/AVX512.
- Windows OCR capabilities `en-US` и `ru-RU` установлены.

## Ограничение доказательности

Сервер не является целевым офисным Windows 10/11 x64 клиентом. Результаты Windows.Media.Ocr и производительности требуют перепроверки на реальном клиентском образе.

## TODO

- WinOCR unpackaged .NET 8 console/WPF spike.
- WinOCR внутри AppContainer.
- Отсутствие admin rights при обычной работе.
- Intel/AMD CPU feature fallback.
- Размер и offline install footprint.

## Windows.Media.Ocr runtime contradiction 2026-12-01

Microsoft docs for `Windows.Media.Ocr` state that desktop apps require package identity/MSIX. Nevertheless, the local unpackaged .NET 8 console harness successfully instantiated `OcrEngine` and processed 100 images on Windows Server 2022 with installed `ru-RU`/`en-US` OCR capabilities. Therefore unpackaged success on this machine must not be treated as compatibility proof for supported Windows 10/11 client SKUs. Production design should either package the OCR helper with MSIX identity or treat unpackaged behavior as unsupported until validated on target SKUs. Russian OCR requires the Russian OCR language capability; availability can be blocked by language-pack policy and cannot be assumed on arbitrary office PCs.
