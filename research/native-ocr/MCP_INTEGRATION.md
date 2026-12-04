# MCP_INTEGRATION.md — контракты существующего Hub.AgentTools (факт, read-only анализ)

Источник: `C:\Project\HUB-IT-oc-integration\desktop\Hub.AgentTools\` (интеграционная ветка, НЕ изменять).
Дата анализа: 2026-12-01.

## Существующие инструменты (факт)

| tool | статус | что делает |
|---|---|---|
| `read_document` | работает | DOCX/XLSX текст, workspace-relative |
| `read_pages` | **заглушка fail-closed** | PDF отключён «until a bounded PDF parser integration exists» |
| `extract_tables` | работает | DOCX/XLSX таблицы; PDF-таблицы вне MVP |
| `validate_artifact` | работает | reopen+parse проверка DOCX/XLSX |
| `create_docx` / `create_xlsx` | работает | создание в output/, без перезаписи |

## Контрактные инварианты (обязательны для новых движков)

- Пути строго workspace-relative; absolute paths запрещены (broker-approved workspace).
- Все входы bounded: maxChars 100..100000, maxRows 1..5000, max 20 страниц/вызов.
- Результаты structured: Path, Format, SizeBytes, Sha256, Warnings[], Truncated.
- CancellationToken на каждом инструменте.
- MCP-аннотации: ReadOnly/OpenWorld=false/UseStructuredContent; create — ReadOnly=false, Destructive=false.
- Fail-closed: если движок недоступен/неподдержан — контролируемая ошибка, не exception наружу.
- Постраничный контракт уже есть: DocumentPageResult(Number, Text, Chars, Truncated) — расширять его полями source/coordinates/quality, не ломая.

## Разъём для нашего pipeline

`read_pages` — точная точка интеграции PDF-pipeline (PdfPig text-layer + PDFium render + liteonnx OCR,
per-page решение). Требования пользователя маппируются так:

- страница, источник извлечения (text-layer|ocr), предупреждения о качестве → расширение DocumentPageResult;
- повреждённый/частичный текстовый слой → эвристика nativeChars + warnings;
- смешанные PDF → per-page решение (уже заложено в прототипе PdfPipelineBench);
- OCR как отдельный инструмент → новый `ocr_image`/`ocr_pages` (согласовать имя).

## План адаптера (исследовательская ветка, без merge)

1. Скопировать контрактные record-типы как есть.
2. Реализовать read_pages поверх PdfPipeline: text-layer → fallback OCR per page.
3. Хранить raw OCR и corrected отдельно (поля RawText/CorrectedText или warnings).
4. Прогнать существующие Hub.AgentTools.Tests как регрессию формы контрактов.
