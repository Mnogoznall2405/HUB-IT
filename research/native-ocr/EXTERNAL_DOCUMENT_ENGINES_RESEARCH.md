# EXTERNAL_DOCUMENT_ENGINES_RESEARCH.md — V4 исследование готовых .NET Document Intelligence проектов

Статус: **исследование в процессе** — фундамент заложен, бенчмарк-сравнение продолжается в следующей сессии.
Клонируемое окружение: `C:\Project\ocr-research-artifacts\ext-engines` (все 9 репозиториев, shallow clone).

## 1. Инвентаризация лицензий (проверено по файлам в клонах)

| Репозиторий | Лицензия кода | Доказательство | Примечания |
|---|---|---|---|
| EasyOcrSharp | **MIT** | LICENSE, «Copyright (c) 2025 EasyOcrSharp Contributors» | Веса: HF repo EasyOcrSharp/EasyOcrSharp-models — **License: apache-2.0-and-mit** (проверено на HF 2026-03-13) |
| DoclingDotNet | **НЕТ ЛИЦЕНЗИИ** | корень и подкаталоги без LICENSE | Форк-порт docling (MIT upstream), но отсутствие явной лицензии = юридический риск reuse |
| PaddleSharp | **Apache-2.0** | LICENSE | Native Paddle inference libs — отдельная проверка |
| tabula-sharp | **MIT** | LICENSE (c) 2020 BobLd | |
| camelot-sharp | **MIT** | LICENSE (c) 2020 BobLd | |
| PdfPig | **Apache-2.0** | LICENSE | Уже используется в Hub.Documents.Pdf |
| TableStructureRec | Copyright (c) 2021 RapidAI (Apache-like, проверить точно) | LICENSE | **Python-проект** — код disqualified по мандату, но ONNX-модели RapidAI потенциально portable |
| TesseractOCR (Sicos1977) | нет в корне клона — проверить | — | Wrapper над native tesseract (Apache-2.0 engine) |
| tesseract (charlesw) | проверить (обычно Apache-2.0) | LICENSE пуст при shallow inspect | |

**Обязательная проверка до любого reuse:** веса моделей EasyOCR (recognition), SLANet/SLA NeXt/PP-DocLayout (PaddleOCR-происхождение — обычно Apache-2.0, но HuggingFace-репозиторий EasyOcrSharp-models должен подтверждать), словари, нативные зависимости (libtesseract, Paddle inference, Clipper2 — MIT, ZXing — Apache).

## 2. Ключевые архитектурные находки (по исходному коду)

### EasyOcrSharp — самая значимая находка V4

Проверено напрямую в клоне (`src/EasyOcrSharp/`):

- **TargetFramework: `net10.0`** — не .NET 8. Переиспользование возможно только через изолированный worker на .NET 10 (мандат это допускает: «либо изолированного worker на .NET 10») либо порт компонентов с downgrade-рисками. Весь HUB Assistant НЕ переносим.
- Зависимость `Microsoft.ML.OnnxRuntime 1.31.1` — тот же семейство runtime, что в Hub.Documents.Ocr: ONNX-совместимость моделей подтверждаема переносом.
- **Structure/ subsystem существует и полноценен** (37 файлов с SLANet/PP-Structure совпадениями):
  - `Structure/Table/SlanetTableRecognizer.cs` — 861 строка, реальный `InferenceSession` ONNX-инференс SLANet, парсинг HTML-структуры таблиц;
  - `Structure/Table/SlaNeXtTableRouter.cs` — маршрутизация wired/wireless таблиц (SLA NeXt);
  - `Structure/Layout/RtDetrLayoutDetector.cs`, `PicoDetLayoutDetector.cs` — layout-детекторы (PP-DocLayout-подобные);
  - `Structure/ReadingOrder/XyCutEnhanced.cs` — порядок чтения;
  - `Structure/Engine/StructureModelRegistry.cs` — реестр моделей: **загрузка с HuggingFace** (`huggingface.co/EasyOcrSharp/EasyOcrSharp-models/resolve/main`) — offline-режим требует предустановленного кэша моделей, что допустимо в нашей изоляции (модели распространяются с дистрибутивом + SHA256 по MANIFEST, как уже сделано в worker).
  - Экспортеры: HTML/Docx/Xlsx/Markdown.
- Дополнительно: ZXing barcode, SymSpell-коррекция, метрики точности — потенциально полезные компоненты.

**Гипотеза гибрида:** layout+table+reading-order конвейер EasyOcrSharp закрывает в точности слабые места Hub.Documents (column assignment 0.338, порядок чтения, бескаркасные таблицы) без самостоятельной разработки алгоритмов.

### DoclingDotNet

- «staged .NET port effort for Docling» (AGENTS.md репозитория) — незрелый порт, структура `upstream/` + `patches/` + `dotnet/`.
- **Лицензия отсутствует** — до разрешения нельзя reuse. Проверить глубже в следующей сессии; вероятно останется reference-only.

### PaddleSharp

- `src/Sdcb.PaddleOCR/PaddleOcrTableRecognizer.cs` существует — table recognition отдельно от OCR, как запрошено мандатом.
- Работает на собственном native Paddle inference runtime (не ONNX) — конфликт с требованием «перенос на существующий ONNX Runtime» требует конвертации моделей paddle→onnx (RapidAI уже делает это для своих моделей — возможный путь).
- Проверить: версии нативных библиотек, размер дистрибутива, .NET 8 совместимость (PaddleSharp обычно netstandard/net6+).

### TableStructureRec (RapidAI)

- **Python** — код непригоден для production по мандату. Но: RapidAI публикует table recognition в ONNX (wired/wireless/table-cls) — те же классы моделей, что у EasyOcrSharp SLANet-router. Кандидатный путь: взять ONNX-веса RapidAI + реализацию инференса из EasyOcrSharp/собственную.

### tabula-sharp / camelot-sharp / PdfPig

- tabula-sharp и camelot-sharp построены на PdfPig — извлечение таблиц из **электронных** PDF (текстовый слой + линии). Не решают OCR-таблицы, но закрывают electronic-PDF ветку точнее наивного чтения текстового слоя. Проверить бенчмарком на synthetic corpus (pdf-генератор с векторными таблицами).

### Tesseract wrappers

- Два конкурирующих wrapper (Sicos1977 активнее поддерживается, net8-совместимость проверить). Ценность по мандату — не плоский текст, а `AnalyseLayout`/`PageIterator`/`hOCR`/TSV/ALTO: структурные выходы для сравнения с нашим и EasyOcrSharp конвейерами. Tesseract — native dependency (VC++ runtime, языковые traineddata ~2-30 МБ), Apache-2.0.

## 3. Предварительная матрица reuse (гипотезы до бенчмарка)

| Компонент | Решение | Обоснование |
|---|---|---|
| OCR recognition (текущий PP-OCRv5 в Hub.Documents.Ocr) | **оставить own** | CER 0.087, интегрировано, размер мал |
| Структура таблиц wired/wireless | **адаптировать EasyOcrSharp SLANet+SLA NeXt** (компонентно, не целиком) | доказанная полноценная реализация на ONNX; наша — слабое место (0.338) |
| Layout-анализ (колонтитулы, заголовки, порядок чтения) | **адаптировать EasyOcrSharp RT-DETR/PicoDet layout + XyCut** | greenfield в Hub сейчас |
| Electronic-PDF таблицы | **кандидат tabula-sharp/camelot-sharp** | MIT, на PdfPig — уже в дереве зависимостей |
| Унифицированная модель документа | reference DoclingDotNet, **own реализация контрактов** | лицензионный риск + незрелость |
| Tesseract | **оценить бенчмарком** — кандидат на layout-структуры/fallback engine | не замена, а компаратор и возможный second opinion |
| TableStructureRec | модели как веса, код — нет | Python |

## 4. План бенчмарка (следующая сессия, единый корпус corpus-main-v3 + cell-level truth)

1. Поднять EasyOcrSharp standalone (net10 worker или их CLI), прогнать corpus-main-v3, сравнить: CER/WER/cell-exact/row-col accuracy/column assignment/reading order vs v34 baseline. Замерить cold start, RAM, размер дистрибутива.
2. Разрешить offline-модели: скачать HF-кэш один раз, зафиксировать SHA256, проверить отсутствие сетевых обращений при повторном запуске.
3. PaddleSharp TableRecognizer отдельный прогон на table-страницах (26 стр. корпуса) — сравнение со SlanetTableRecognizer.
4. tabula/camelot на electronic PDF (нужен генератор векторных таблиц в PDF — расширение gen-soak).
5. Tesseract structural outputs (TSV/hOCR) на корпусе — сравнение layout-качества.
6. Итоговая таблица: точность × память × cold start × размер × лицензия × runtime-совместимость.
7. Реализация лучшего подтверждённого гибрида в Hub.Documents (компонентно, без целых тяжёлых проектов, без смены runtime основного продукта).

## 5. Риски и ограничения

- net10.0 EasyOcrSharp: обновление runtime desktop-продукта НЕ выполняется без согласования — только isolated worker или порт компонентов на net8 с проверкой совместимости (OnnxRuntime 1.31.1 доступен и на net8).
- Загрузка моделей с HF в runtime недопустима — только предустановка + integrity check.
- Лицензии весов EasyOcrSharp-моделей подтверждены (apache-2.0-and-mit). Осталось проверить: нативные зависимости PaddleSharp, traineddata Tesseract, RapidAI-веса.
- Бенчмарк ещё не выполнен — все reuse-решения выше гипотезы, не доказательства.


## 6. Benchmark results V4.1 (corpus-main-v3, unified scorer, measured this session)

| Metric | Hub.Documents v34 | EasyOcrSharp OCR (CRAFT+CRNN cyrillic) | Tesseract 5.5 fast rus+eng |
|---|---|---|---|
| coverage | 1.00 | 1.00 | 1.00 |
| CER | **0.087** | 0.229 | 0.147 |
| WER | 0.323 | 0.395 | **0.173** |
| numbers recall | **1.00** | 0.77 | 0.836 |
| dates recall | **1.00** | 0.91 | 0.95 |
| amounts recall | **0.988** | 0.93 | 0.798 |
| serials recall | 0.85 | 0.87 | **0.94** |
| p50 ms/page | ~990 | 15061 | **776** |

KEY FINDINGS (evidence-backed):
1. EasyOcrSharp recognition is far weaker than ours on cyrillic corpus AND 15x slower —
   variant B (full EasyOcrSharp) eliminated for recognition. Models: craft_mlt_25k.onnx 79MB
   detector + cyrillic_g2/latin_g2 14.5MB recognizers.
2. Tesseract is a full candidate, not a baseline: WER 0.173 already meets the <=0.20 target,
   serials 0.94 near the 0.95 target, at comparable speed. Weaknesses: CER 0.147, amounts
   0.798 (partially an artifact: row amounts are read, ITOTO totals fail). TesseractOCR
   5.5.5 NuGet bundles native tesseract55.dll+leptonica-1.87.0.dll, Apache-2.0, netstandard2.0.
3. BREAKTHROUGH: EasyOcrSharp PP-StructureV3 pipeline (AnalyzeDocumentAsync) on invoice-table
   pages produces essentially PERFECT structure: exact 5-column thead, 6 data rows + ITOTO row,
   item names in SINGLE cells (vs our fragmentation into 3-4 false columns), all amounts in
   correct positions. Requires passing Languages=[ru,en] in DocumentAnalysisOptions, otherwise
   cyrillic comes out as latin gibberish. Residual noise: one-char recognition errors
   (omega for 3, homoglyph C/C mixing) — exactly what our recognition engine handles better.
4. THE HYBRID FORMULA (evidentiary): SLANet structure + Hub recognition quality.
   Integration path candidates: (1) structure-only usage — cell regions from EasyOcrSharp,
   text via Hub recognizer on cell crops; (2) full pipeline + post-correction.
   Cost concern: full structure analysis 13-24 s/page on CPU incl model warm-up — needs
   per-component profiling and the Fast/Structure/Accurate profile split.

Models pulled once into cache (108MB OCR + structure models), --offline flag verified
working (air-gapped mode built into the CLI). .NET 10.0.404 SDK portable in artifacts
(research-only tooling, not production).


## 7. net8 portability verdict (PROVEN end-to-end)

Upstream commit: 6d32e705be4ee58d86752f42357e8dea35e166ef (2026-11-15), v3.2.0, MIT.
Retargeting EasyOcrSharp to net8.0 requires exactly:
1. PdfRasterizer.cs: System.Threading.Lock -> object (1 line, lock() semantics identical)
2. DBPostProcess.cs: explicit ReadOnlySpan cast at one overload call (net10 span resolution)
3. Internal/Net8Compat.cs: minimal OrderedDictionary shim (45 lines, Add/Count/enumeration)
4. EXCLUDE Extraction/ZoneOcr*.cs (3 files, net9+ API use beyond shim; feature unneeded for structure)

Verification: structure analysis produces byte-identical TableHtml and block layout on net8
as on net10 (dev-003 invoice-table, 7 blocks, correct cyrillic with Languages=[ru,en]).
NO .NET 10 runtime needed for production integration. Structure subtree is 114 files/1.1MB —
vendoring rejected as too heavy; integration via project reference on pinned patched upstream.
Microsoft.Extensions.* 10.0.x packages multi-target and load fine on net8.

Control experiment same-models isolation: EasyOcrSharp ppocrv5 scan vs Hub pipeline:
serials 0.12 vs our 0.85, CER 0.171 vs 0.087 — Hub post-processing (homoglyph/wordlist/respacer)
is a competitive advantage to KEEP. Their WER 0.226 vs our 0.323 — word assembly worth adopting.

Cell-level structural comparison (26 table pages, 962 truth cells):
- Hub v34 algorithm: dim accuracy 0/26, positional cell exact 0.004, x-based column assignment 0.338
- PP-StructureV3 SLANet: dim accuracy 26/26 = 100%, positional cell exact 0.719, anywhere 0.736
Residual 28% errors classified: single-char digit confusion in qty column (3->t/omega, 6->9, 8->infinity)
+ homoglyph script mixing (CF<->CF, cable<->cable) — both fixable by Hub correctors + numeric-column
validation re-recognition. Cost: ~18.6 s/page full structure analysis on CPU — requires profiling
and profile-gating (Fast/Structure/Accurate), not acceptable as unconditional default.
