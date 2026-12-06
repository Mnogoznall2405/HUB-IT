# ACCURACY_REPORT

Пока нет локально воспроизведённых метрик точности.

Будут заполнены после прогонов DEV/HOLDOUT: CER, WER, русский/английский, числа, даты, суммы, серийные номера, критичные путаницы `О/0`, `З/3`, `В/8`, `I/1`, кириллица/латиница, десятичные разделители, пропуски строк и hallucinated text.

## 100-page synthetic corpus result, sequential single-process runs (2026-12-01)

Corpus: 100 generated pages, 80 DEV / 20 HOLDOUT, mixed DPI 150-600. Overall includes intentionally difficult tables, two-column pages and 90/180-degree pages. `plain` below means orientation-0 memo/order/mixed-tech/smallprint/rotated pages only; `tables` combines act-table and invoice-table.

| Engine | Overall CER/WER | Plain CER/WER | Tables CER | 90/180 CER | Two-column CER | Number/Date/Amount/Serial exact |
|---|---|---|---|---|---|---|
| Tesseract 5.4 rus+eng PSM6 | 0.302 / 0.458 | 0.028 / 0.045 | 0.575 | 0.970 | 0.632 | 0.87 / 0.91 / 0.64 / 0.87 |
| Windows.Media.Ocr ru-RU | 0.249 / 0.334 | 0.031 / 0.064 | 0.530 | 0.890 | 0.344 | 0.90 / 0.69 / 0.88 / 0.83 |
| PaddleSharp CyrillicV5 t4 | 0.249 / 0.320 | 0.036 / 0.048 | 0.379 | 0.833 | 0.670 | 0.96 / 0.95 / 0.95 / 0.17 |

Interpretation: table/two-column/orientation dominate overall CER and should be treated as layout/pipeline problems rather than pure recognition quality. PaddleSharp is strongest for numbers/dates/amounts and tables, but has a critical Cyrillic/Latin substitution failure in serial numbers (`HB` often becomes Cyrillic `НВ`), making direct INTEGRATE impossible. Windows OCR is strongest for two-column reading order in this corpus and is much faster. No engine handles 90/180 orientation adequately without an explicit orientation stage.
