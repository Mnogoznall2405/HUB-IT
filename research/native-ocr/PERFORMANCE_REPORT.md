# PERFORMANCE_REPORT

Пока нет локально воспроизведённых метрик производительности.

Тестовая машина — Windows Server 2022, Xeon Gold 6248R, 16 ядер/16 потоков, 32 ГБ RAM. Это не типовой офисный Windows 10/11 клиент; перенос выводов на слабые ПК требует отдельной проверки.

## Предварительные размеры harness output (не trimmed installer)

Измерено на `bin/Release` без упаковки, 2026-12-01:

| Harness | Весь output | x64-ish после исключения win-x86/arm64/non-Windows runtime assets |
|---|---:|---:|
| OcrBench baseline | 63.5 MB | зависит от Tesseract/Windows OCR вне процесса |
| RapidOcrBench | 692.3 MB | 346.2 MB |
| PaddleSharpBench | 563.7 MB | 499.4 MB |

Крупнейшие компоненты PaddleSharp: `Sdcb.PaddleOCR.Models.LocalV5.dll` 110.7 MB, `paddle_inference_c.dll` 88.7 MB, `mklml.dll` 88.4 MB, `OpenCvSharpExtern.dll` 59.2 MB, `mkldnn.dll` 45.8 MB, `phi.dll` 43.9 MB. Embedded LocalV5 assembly содержит модели для многих языков; для production требуется либо урезанный model payload, либо заранее упакованные только нужные модели. Эти числа не являются размером финального MSI.

## 100-page sequential result on Xeon Gold 6248R, 16C/32GB, Windows Server 2022

| Engine | p50 ms/page | p95 ms/page | pages/min | max observed RSS |
|---|---:|---:|---:|---:|
| Tesseract CLI PSM6 | 1188 | 2831 | 42.2 | 408 MB sampler/child max artifact |
| Windows.Media.Ocr ru-RU | 106 | 630 | 321.6 | 208 MB |
| PaddleSharp CyrillicV5 MKL t4 | 4306 | 9069 | 11.7 | 844 MB |

PaddleSharp t8 on a 10-page subset did not materially improve mean time (4248 ms vs t4 smoke/full-class behavior) and reached ~730 MB within 10 pages, so simply increasing `cpuMathThreadCount` is not an optimization. RSS rises during the first pages and then mostly plateaus, but long-running cancellation/dispose behavior remains unverified.
